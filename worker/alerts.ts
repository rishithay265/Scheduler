// Email alerts go through an outbox table. The publish path only inserts a
// row, in the same transaction as the status change, so an alert is never
// lost and never blocks a publish. `deliverNotifications` sends them.

import type pg from "pg";
import { errorText } from "../src/lib/platforms/errors";
import { PLATFORM_LABEL } from "../src/lib/platforms/limits";
import { formatInZone } from "../src/lib/time";
import type { Deps, Job } from "./types";

type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;
const MAX_SEND_ATTEMPTS = 5;

function excerpt(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "(no caption)";
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function where(job: Job): string {
  return `${PLATFORM_LABEL[job.platform]} (@${job.account.username})`;
}

export async function queuePostAlert(
  db: Queryable,
  deps: Pick<Deps, "appUrl">,
  job: Job,
  kind: "post_failed" | "needs_review",
  reason: string,
  attemptId: string,
): Promise<void> {
  const when = formatInZone(job.scheduledAt, job.user.timezone);
  const subject = kind === "post_failed" ? `Post failed on ${where(job)}` : `Check a post on ${where(job)}`;
  const lines =
    kind === "post_failed"
      ? [
          `A scheduled post did not publish to ${where(job)}.`,
          "",
          `Scheduled for: ${when} (${job.user.timezone})`,
          `Caption: ${excerpt(job.caption)}`,
          `Reason: ${reason}`,
          "",
          `Fix it and retry from the history page: ${deps.appUrl}/history`,
        ]
      : [
          `A post to ${where(job)} was sent, and the platform did not confirm whether it went live.`,
          "It has not been retried, so that it cannot go out twice.",
          "",
          `Scheduled for: ${when} (${job.user.timezone})`,
          `Caption: ${excerpt(job.caption)}`,
          `Detail: ${reason}`,
          "",
          `Look at the account, then mark the post as live or post it again here: ${deps.appUrl}/history`,
        ];
  await db.query(
    `insert into notifications (user_id, kind, target_id, account_id, dedupe_key, subject, body)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (dedupe_key) do nothing`,
    // Keyed on the attempt, so the same outcome recorded twice sends one email.
    [job.userId, kind, job.targetId, job.account.id, `${kind}:${attemptId}`, subject, lines.join("\n")],
  );
}

export async function queueReconnectAlert(
  db: Queryable,
  deps: Pick<Deps, "appUrl">,
  account: { id: string; userId: string; platform: "instagram" | "x"; username: string },
  reason: string,
): Promise<void> {
  const name = `${PLATFORM_LABEL[account.platform]} (@${account.username})`;
  await db.query(
    `insert into notifications (user_id, kind, account_id, dedupe_key, subject, body)
     values ($1, 'account_reconnect', $2, $3, $4, $5)
     on conflict (dedupe_key) do nothing`,
    [
      account.userId,
      account.id,
      `account_reconnect:${account.id}:${Date.now().toString(36)}`,
      `Reconnect ${name}`,
      [
        `${name} stopped accepting the saved login, so nothing can publish to it.`,
        "",
        `Reason: ${reason}`,
        "",
        "Posts scheduled for this account will fail until you reconnect it.",
        `Reconnect here: ${deps.appUrl}/accounts`,
      ].join("\n"),
    ],
  );
}

/**
 * Marks an account as needing a reconnect. Queues one email on the change
 * from active, so a batch of posts failing on the same dead token sends one.
 */
export async function markNeedsReconnect(
  db: Queryable,
  deps: Pick<Deps, "appUrl">,
  accountId: string,
  reason: string,
): Promise<boolean> {
  const { rows } = await db.query(
    `update social_accounts set status = 'needs_reconnect', status_reason = $2
      where id = $1 and status = 'active'
      returning id, user_id, platform, username`,
    [accountId, reason.slice(0, 500)],
  );
  if (!rows[0]) return false;
  await queueReconnectAlert(db, deps, { id: rows[0].id, userId: rows[0].user_id, platform: rows[0].platform, username: rows[0].username }, reason);
  return true;
}

/** Sends pending alerts. Safe to run from several workers: rows are locked while one sends them. */
export async function deliverNotifications(deps: Pick<Deps, "pool" | "sendEmail" | "log">, limit = 20): Promise<number> {
  const client = await deps.pool.connect();
  let sent = 0;
  try {
    await client.query("begin");
    const { rows } = await client.query(
      `select n.id, n.subject, n.body, n.attempts, u.email, u.alert_email, u.email_alerts
         from notifications n join users u on u.id = n.user_id
        where n.status = 'pending'
        order by n.created_at
        limit $1
        for update of n skip locked`,
      [limit],
    );
    for (const n of rows) {
      const to = (n.alert_email as string | null) || (n.email as string);
      if (!n.email_alerts) {
        await client.query("update notifications set status = 'skipped', error = 'Email alerts are turned off in settings' where id = $1", [n.id]);
        continue;
      }
      if (!deps.sendEmail) {
        await client.query("update notifications set status = 'skipped', error = 'Email is not configured on the worker (RESEND_API_KEY)' where id = $1", [n.id]);
        continue;
      }
      try {
        await deps.sendEmail({ to, subject: n.subject, text: n.body });
        await client.query("update notifications set status = 'sent', sent_at = now(), attempts = attempts + 1, error = null where id = $1", [n.id]);
        sent++;
      } catch (e) {
        const attempts = (n.attempts as number) + 1;
        await client.query("update notifications set status = $2, attempts = $3, error = $4 where id = $1", [
          n.id,
          attempts >= MAX_SEND_ATTEMPTS ? "failed" : "pending",
          attempts,
          errorText(e).slice(0, 500),
        ]);
        deps.log.warn("alert email failed", { notification: n.id, attempts, error: errorText(e) });
      }
    }
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return sent;
}
