// Per-account usage, counted from usage_events. The numbers and where they
// come from are in docs/platform-limits.md.

import type pg from "pg";
import { PublishError } from "../src/lib/platforms/errors";
import { INSTAGRAM_LIMITS, X_LIMITS, type Platform } from "../src/lib/platforms/limits";

export type UsageKind = "publish" | "container";
type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;
type Rule = { max: number; windowMs: number; label: string };

const MIN = 60_000;
const HOUR = 60 * MIN;

export function accountRules(platform: Platform, kind: UsageKind, dailyLimit?: number): Rule[] {
  if (platform === "x") {
    if (kind !== "publish") return [];
    return [
      { max: X_LIMITS.postsPer15Min, windowMs: 15 * MIN, label: `${X_LIMITS.postsPer15Min} posts per 15 minutes` },
      { max: X_LIMITS.postsPer3Hours, windowMs: 3 * HOUR, label: `${X_LIMITS.postsPer3Hours} posts per 3 hours` },
    ];
  }
  if (kind === "container") {
    return [{ max: INSTAGRAM_LIMITS.containersPerDay, windowMs: INSTAGRAM_LIMITS.usageWindowMs, label: `${INSTAGRAM_LIMITS.containersPerDay} media containers per 24 hours` }];
  }
  // With Meta's live figure in hand, that figure is the limit. Without it, the lower documented one.
  const max = dailyLimit ?? INSTAGRAM_LIMITS.publishPerDayFallback;
  return [{ max, windowMs: INSTAGRAM_LIMITS.usageWindowMs, label: `${max} posts per 24 hours` }];
}

/**
 * When the account may next do `kind`, or null if it may now. For a full
 * window that is the moment its oldest counted event ages out.
 */
export async function nextAllowedAt(
  db: Queryable,
  account: { id: string; platform: Platform },
  kind: UsageKind,
  dailyLimit?: number,
): Promise<{ at: Date; label: string } | null> {
  let worst: { at: Date; label: string } | null = null;
  for (const rule of accountRules(account.platform, kind, dailyLimit)) {
    // The (max)th newest event in the window: when it leaves, a place opens.
    const { rows } = await db.query(
      `select occurred_at + ($4::bigint * interval '1 millisecond') as free_at
         from usage_events
        where account_id = $1 and kind = $2 and occurred_at > now() - ($4::bigint * interval '1 millisecond')
        order by occurred_at desc
        offset $3 limit 1`,
      [account.id, kind, rule.max - 1, rule.windowMs],
    );
    if (rows[0] && (!worst || rows[0].free_at > worst.at)) worst = { at: rows[0].free_at, label: rule.label };
  }
  if (account.platform === "x" && kind === "publish") {
    const { rows } = await db.query(
      `select occurred_at + interval '24 hours' as free_at
         from usage_events
        where platform = 'x' and kind = 'publish' and occurred_at > now() - interval '24 hours'
        order by occurred_at desc
        offset $1 limit 1`,
      [X_LIMITS.appPostsPer24Hours - 1],
    );
    if (rows[0] && (!worst || rows[0].free_at > worst.at)) {
      worst = { at: rows[0].free_at, label: `${X_LIMITS.appPostsPer24Hours} posts per 24 hours for the whole app` };
    }
  }
  return worst;
}

export function limitError(platform: Platform, hit: { at: Date; label: string }): PublishError {
  return new PublishError("rate_limit", `Holding this post to stay inside ${platform === "x" ? "X" : "Instagram"}'s limit of ${hit.label}`, {
    code: "local_limit",
    retryAt: hit.at,
  });
}

/**
 * Counts one use, or throws a rate_limit error if the account is at its
 * limit. Must run inside a transaction: the advisory lock makes check and
 * insert atomic across workers publishing for the same account.
 */
export async function reserveUsage(
  tx: pg.PoolClient,
  account: { id: string; userId: string; platform: Platform },
  kind: UsageKind,
  dailyLimit?: number,
): Promise<void> {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`usage:${account.id}`]);
  const hit = await nextAllowedAt(tx, account, kind, dailyLimit);
  if (hit) throw limitError(account.platform, hit);
  await tx.query("insert into usage_events (account_id, user_id, platform, kind) values ($1, $2, $3, $4)", [
    account.id,
    account.userId,
    account.platform,
    kind,
  ]);
}

/** Usage rows older than every window are no use to anyone. */
export async function pruneUsage(db: Queryable): Promise<void> {
  await db.query("delete from usage_events where occurred_at < now() - interval '8 days'");
}
