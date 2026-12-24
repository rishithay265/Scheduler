// Publishing one claimed target, and settling its outcome.
//
// The rule everything here serves: a target is published at most once.
//  1. Every write to a target is conditional on this worker's claim token.
//  2. Just before the one call that makes a post public, a marker
//     (publish_attempts.publish_requested_at) is committed.
//  3. If that call ends without a clear answer, the platform is checked. The
//     post is retried only if the platform shows it is not there. Otherwise a
//     person decides (needs_review).

import type pg from "pg";
import { redact } from "../src/lib/crypto";
import { LeaseLostError, PublishError, errorText } from "../src/lib/platforms/errors";
import { PLATFORM_LABEL } from "../src/lib/platforms/limits";
import { hasErrors, validateTarget } from "../src/lib/validation";
import { markNeedsReconnect, queuePostAlert } from "./alerts";
import type { Claim } from "./claim";
import { getAccessToken } from "./tokens";
import type { Deps, Job, PublishContext, Publisher, Reconciled } from "./types";
import { limitError, nextAllowedAt, reserveUsage } from "./usage";

type Attempt = { id: string; no: number };

type Outcome =
  | { type: "published"; postId: string; url: string | null; reconciled?: boolean }
  | { type: "retry"; error: PublishError; waitMs: number }
  | { type: "failed"; error: PublishError; counted: boolean; alert: boolean }
  | { type: "needs_review"; error: PublishError }
  | { type: "deferred"; error: PublishError; until: Date }
  | { type: "interrupted"; message: string };

const clean = (text: string, max = 1000) => redact(text).slice(0, max);

// ---------------------------------------------------------------------------
// loading
// ---------------------------------------------------------------------------

/** Everything needed to publish a target, or null if this worker no longer holds the claim. */
export async function loadJob(deps: Pick<Deps, "pool">, claim: Claim): Promise<Job | null> {
  const { rows } = await deps.pool.query(
    `select t.id, t.post_id, t.user_id, t.platform, t.scheduled_at, t.timezone, t.attempt_count, t.caption_override,
            t.platform_container_id, t.container_fingerprint,
            p.caption as post_caption,
            a.id as account_id, a.platform_user_id, a.username, a.status as account_status,
            u.email, u.alert_email, u.email_alerts, u.timezone as user_timezone
       from post_targets t
       join posts p on p.id = t.post_id
       join social_accounts a on a.id = t.account_id
       join users u on u.id = t.user_id
      where t.id = $1 and t.claimed_by = $2 and t.status = 'publishing'`,
    [claim.targetId, claim.claim],
  );
  const r = rows[0];
  if (!r) return null;
  const media = await deps.pool.query(
    `select m.id, m.storage_path, m.filename, m.mime_type, m.kind, m.size_bytes, m.width, m.height, m.duration_ms
       from post_media pm join media m on m.id = pm.media_id
      where pm.post_id = $1 order by pm.position`,
    [r.post_id],
  );
  return {
    targetId: r.id,
    postId: r.post_id,
    userId: r.user_id,
    platform: r.platform,
    claim: claim.claim,
    scheduledAt: r.scheduled_at,
    timezone: r.timezone,
    failures: r.attempt_count,
    caption: r.caption_override ?? r.post_caption ?? "",
    media: media.rows.map((m) => ({
      id: m.id,
      storagePath: m.storage_path,
      filename: m.filename,
      mimeType: m.mime_type,
      kind: m.kind,
      sizeBytes: Number(m.size_bytes),
      width: m.width,
      height: m.height,
      durationMs: m.duration_ms,
    })),
    account: {
      id: r.account_id,
      userId: r.user_id,
      platform: r.platform,
      platformUserId: r.platform_user_id,
      username: r.username,
      status: r.account_status,
    },
    containerId: r.platform_container_id,
    containerFingerprint: r.container_fingerprint,
    user: { email: r.email, alertEmail: r.alert_email, emailAlerts: r.email_alerts, timezone: r.user_timezone },
  };
}

async function openAttempt(deps: Pick<Deps, "pool" | "workerId">, job: Job): Promise<Attempt> {
  const { rows } = await deps.pool.query(
    `insert into publish_attempts (target_id, user_id, attempt_no, worker_id)
     select $1, $2, (select count(*) + 1 from publish_attempts where target_id = $1), $3
     returning id, attempt_no`,
    [job.targetId, job.userId, deps.workerId],
  );
  return { id: rows[0].id, no: rows[0].attempt_no };
}

export const publisherFor = (deps: Pick<Deps, "publishers">, job: Job): Publisher => deps.publishers[job.platform];

// ---------------------------------------------------------------------------
// lease
// ---------------------------------------------------------------------------

/** Keeps the claim alive while `fn` runs. A worker that dies stops extending it, and the target is recovered. */
async function withHeartbeat<T>(deps: Pick<Deps, "pool" | "settings" | "log">, job: Job, fn: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {
    deps.pool
      .query(
        `update post_targets set lease_expires_at = now() + ($3::bigint * interval '1 millisecond')
          where id = $1 and claimed_by = $2 and status = 'publishing'`,
        [job.targetId, job.claim, deps.settings.leaseMs],
      )
      .catch((e) => deps.log.warn("heartbeat failed", { target: job.targetId, error: errorText(e) }));
  }, deps.settings.heartbeatMs);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

// ---------------------------------------------------------------------------
// context handed to a publisher
// ---------------------------------------------------------------------------

type ContextState = { requested: boolean };

async function makeContext(deps: Deps, job: Job, attempt: Attempt | null, state: ContextState): Promise<PublishContext> {
  const token = await getAccessToken(deps, job.account);
  const notHere = () => {
    throw new Error("This step is not available while checking a past publish");
  };
  return {
    token,
    fetch: deps.fetch,
    sleep: deps.sleep,
    media: deps.media,
    log: deps.log,
    beforePublishCall: async (opts) => {
      if (!attempt) return notHere();
      // One marker, one publish call. A publisher that asks twice has a bug that could post twice.
      if (state.requested) throw new Error("beforePublishCall was called twice in one attempt");
      const tx = await deps.pool.connect();
      try {
        await tx.query("begin");
        const held = await tx.query(
          `update post_targets set lease_expires_at = now() + ($3::bigint * interval '1 millisecond')
            where id = $1 and claimed_by = $2 and status = 'publishing' and lease_expires_at > now()
            returning id`,
          [job.targetId, job.claim, deps.settings.leaseMs],
        );
        if (held.rowCount !== 1) throw new LeaseLostError(job.targetId);
        await reserveUsage(tx, job.account, "publish", opts?.dailyLimit);
        const marked = await tx.query("update publish_attempts set publish_requested_at = now() where id = $1 and outcome is null", [attempt.id]);
        if (marked.rowCount !== 1) throw new LeaseLostError(job.targetId);
        await tx.query("commit");
        state.requested = true;
      } catch (e) {
        await tx.query("rollback").catch(() => {});
        throw e;
      } finally {
        tx.release();
      }
    },
    recordUsage: async (kind) => {
      if (!attempt) return notHere();
      const tx = await deps.pool.connect();
      try {
        await tx.query("begin");
        await reserveUsage(tx, job.account, kind);
        await tx.query("commit");
      } catch (e) {
        await tx.query("rollback").catch(() => {});
        throw e;
      } finally {
        tx.release();
      }
    },
    saveContainer: async (containerId, fingerprint) => {
      const r = await deps.pool.query(
        `update post_targets set platform_container_id = $3, container_fingerprint = $4
          where id = $1 and claimed_by = $2 and status = 'publishing'`,
        [job.targetId, job.claim, containerId, fingerprint],
      );
      if (r.rowCount !== 1) throw new LeaseLostError(job.targetId);
      job.containerId = containerId;
      job.containerFingerprint = fingerprint;
    },
  };
}

// ---------------------------------------------------------------------------
// settling
// ---------------------------------------------------------------------------

const RELEASE = "claimed_by = null, claimed_at = null, lease_expires_at = null";
const HELD = "where id = $1 and status = 'publishing' and claimed_by = $2";

/**
 * Writes an outcome to the target and its attempt in one transaction.
 * Returns false, changing nothing, if this worker no longer holds the claim.
 */
async function settle(deps: Deps, job: Job, attempt: Attempt, outcome: Outcome): Promise<boolean> {
  const tx = await deps.pool.connect();
  try {
    await tx.query("begin");
    let updated: pg.QueryResult;
    const err = "error" in outcome ? outcome.error : null;
    const errCols = [err?.kind ?? null, err?.code ?? null, err ? clean(err.message) : null];

    switch (outcome.type) {
      case "published":
        updated = await tx.query(
          `update post_targets
              set status = 'published', platform_post_id = $3, platform_post_url = $4, published_at = now(), next_attempt_at = null,
                  error_kind = null, last_error_code = null, last_error_message = null, ${RELEASE}
            ${HELD}`,
          [job.targetId, job.claim, outcome.postId, outcome.url],
        );
        break;
      case "retry":
        updated = await tx.query(
          `update post_targets
              set status = 'scheduled', attempt_count = attempt_count + 1,
                  next_attempt_at = now() + ($3::bigint * interval '1 millisecond'),
                  error_kind = $4, last_error_code = $5, last_error_message = $6, ${RELEASE}
            ${HELD}`,
          [job.targetId, job.claim, outcome.waitMs, ...errCols],
        );
        break;
      case "failed":
        updated = await tx.query(
          `update post_targets
              set status = 'failed', attempt_count = attempt_count + $3, next_attempt_at = null,
                  error_kind = $4, last_error_code = $5, last_error_message = $6, ${RELEASE}
            ${HELD}`,
          [job.targetId, job.claim, outcome.counted ? 1 : 0, ...errCols],
        );
        break;
      case "needs_review":
        updated = await tx.query(
          `update post_targets
              set status = 'needs_review', next_attempt_at = null,
                  error_kind = $3, last_error_code = $4, last_error_message = $5, ${RELEASE}
            ${HELD}`,
          [job.targetId, job.claim, ...errCols],
        );
        break;
      case "deferred":
        updated = await tx.query(
          `update post_targets
              set status = 'scheduled', next_attempt_at = $3,
                  error_kind = $4, last_error_code = $5, last_error_message = $6, ${RELEASE}
            ${HELD}`,
          [job.targetId, job.claim, outcome.until, ...errCols],
        );
        break;
      case "interrupted":
        updated = await tx.query(`update post_targets set status = 'scheduled', next_attempt_at = null, ${RELEASE} ${HELD}`, [job.targetId, job.claim]);
        break;
    }

    if (updated.rowCount !== 1) {
      await tx.query("rollback");
      return false;
    }

    await tx.query(
      `update publish_attempts
          set finished_at = now(), outcome = $2, error_kind = $3, error_code = $4, error_message = $5,
              platform_post_id = $6, detail = detail || $7::jsonb
        where id = $1`,
      [
        attempt.id,
        outcome.type,
        err?.kind ?? null,
        err?.code ?? null,
        err ? clean(err.message) : outcome.type === "interrupted" ? outcome.message : null,
        outcome.type === "published" ? outcome.postId : null,
        JSON.stringify(outcome.type === "published" && outcome.reconciled ? { reconciled: true } : {}),
      ],
    );

    if (outcome.type === "failed" && outcome.alert) await queuePostAlert(tx, deps, job, "post_failed", clean(outcome.error.message, 500), attempt.id);
    if (outcome.type === "needs_review") await queuePostAlert(tx, deps, job, "needs_review", clean(outcome.error.message, 500), attempt.id);

    await tx.query("commit");
    return true;
  } catch (e) {
    await tx.query("rollback").catch(() => {});
    throw e;
  } finally {
    tx.release();
  }
}

/**
 * The post is live and the normal write found the claim gone. Record the
 * truth regardless: a live post with no record is how duplicates happen.
 */
async function recordPublishedAnyway(deps: Deps, job: Job, attempt: Attempt, postId: string, url: string | null): Promise<void> {
  deps.log.error("published without holding the claim, recording it anyway", { target: job.targetId, attempt: attempt.id });
  await deps.pool.query(
    `update post_targets
        set status = 'published', platform_post_id = $2, platform_post_url = $3, published_at = now(), next_attempt_at = null,
            error_kind = null, last_error_code = null, last_error_message = null, ${RELEASE}
      where id = $1 and status <> 'published'`,
    [job.targetId, postId, url],
  );
  await deps.pool.query(
    `update publish_attempts set finished_at = now(), outcome = 'published', platform_post_id = $2,
            error_kind = null, error_code = null, error_message = null, detail = detail || '{"claim_lost": true}'::jsonb
      where id = $1`,
    [attempt.id, postId],
  );
}

async function settlePublished(deps: Deps, job: Job, attempt: Attempt, postId: string, url: string | null, reconciled = false): Promise<void> {
  let ok = false;
  let lastError: unknown = null;
  // The post is live. Losing this write would leave it to the recovery check, so try hard.
  for (const wait of [0, 500, 2000, 5000]) {
    if (wait) await deps.sleep(wait);
    try {
      ok = await settle(deps, job, attempt, { type: "published", postId, url, reconciled });
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) throw lastError;
  if (!ok) await recordPublishedAnyway(deps, job, attempt, postId, url);
  deps.log.info("published", { target: job.targetId, platform: job.platform, account: job.account.id, reconciled });
}

/** A try that definitely did not publish, for a reason that may pass: retry with backoff, or give up. */
async function retryOrFail(deps: Deps, job: Job, attempt: Attempt, error: PublishError): Promise<void> {
  const failures = job.failures + 1;
  if (failures > deps.settings.maxRetries) {
    const final = new PublishError(error.kind, `${error.message} (gave up after ${failures} tries)`, { code: error.code });
    await settle(deps, job, attempt, { type: "failed", error: final, counted: true, alert: true });
    deps.log.warn("failed after retries", { target: job.targetId, error: error.message });
    return;
  }
  const waitMs = deps.settings.backoffMs[Math.min(failures - 1, deps.settings.backoffMs.length - 1)];
  await settle(deps, job, attempt, { type: "retry", error, waitMs });
  deps.log.info("will retry", { target: job.targetId, failures, waitMs, error: error.message });
}

/**
 * The publish call went out and nobody knows if it landed. Ask the platform.
 * Only a clear "it is not there" allows another try.
 */
export async function settleUnknown(
  deps: Deps,
  job: Job,
  attempt: Attempt,
  ctx: PublishContext | null,
  cause: PublishError,
): Promise<void> {
  let result: Reconciled;
  try {
    const context = ctx ?? (await makeContext(deps, job, null, { requested: true }));
    const { rows } = await deps.pool.query("select publish_requested_at from publish_attempts where id = $1", [attempt.id]);
    const requestedAt: Date = rows[0]?.publish_requested_at ?? new Date();
    result = await publisherFor(deps, job).reconcile(job, { requestedAt }, context);
  } catch (e) {
    result = { state: "unknown", reason: `Could not check ${PLATFORM_LABEL[job.platform]}: ${errorText(e)}` };
  }

  if (result.state === "published") {
    await settlePublished(deps, job, attempt, result.postId, result.url, true);
    return;
  }
  if (result.state === "not_published") {
    const error = new PublishError("transient", `${cause.message}. ${PLATFORM_LABEL[job.platform]} was checked and the post is not there`, {
      code: cause.code ?? "no_answer",
    });
    await retryOrFail(deps, job, attempt, error);
    return;
  }
  const error = new PublishError("unknown_outcome", `${cause.message}. ${result.reason}`, { code: cause.code ?? "unknown_outcome" });
  await settle(deps, job, attempt, { type: "needs_review", error });
  deps.log.warn("needs review", { target: job.targetId, reason: result.reason });
}

// ---------------------------------------------------------------------------
// one target
// ---------------------------------------------------------------------------

function preflight(deps: Pick<Deps, "settings">, job: Job): void {
  if (job.account.status !== "active") {
    throw new PublishError("auth", `${PLATFORM_LABEL[job.platform]} account @${job.account.username} needs reconnecting`, { code: "account_disconnected" });
  }
  const lateMs = Date.now() - job.scheduledAt.getTime();
  if (lateMs > deps.settings.maxLateMs) {
    const hours = Math.round(deps.settings.maxLateMs / 3_600_000);
    throw new PublishError("validation", `This post was still unpublished ${hours} hours after its time, so it was stopped instead of going out late`, {
      code: "missed_window",
    });
  }
  // The editor checks the same rules, but media or captions can change after scheduling.
  const issues = validateTarget(job.platform, job.caption, job.media);
  if (hasErrors(issues)) {
    throw new PublishError("validation", issues.filter((i) => i.level === "error").map((i) => i.message).join(" "), { code: "invalid_post" });
  }
}

async function handleFailure(deps: Deps, job: Job, attempt: Attempt, raw: unknown, state: ContextState, ctx: PublishContext | null): Promise<void> {
  if (raw instanceof LeaseLostError) {
    // Another worker has the target now. Close this attempt and touch nothing else.
    deps.log.warn("claim lost, stopping", { target: job.targetId });
    await deps.pool.query(
      `update publish_attempts set finished_at = now(), outcome = 'interrupted', error_message = 'This worker lost its claim before publishing'
        where id = $1 and outcome is null and publish_requested_at is null`,
      [attempt.id],
    );
    return;
  }

  let error: PublishError;
  if (raw instanceof PublishError) error = raw;
  else if (state.requested) error = new PublishError("unknown_outcome", `The worker hit an error after sending the publish call: ${errorText(raw)}`, { code: "internal" });
  else error = new PublishError("transient", `Worker error: ${errorText(raw)}`, { code: "internal" });

  // After the marker, only an explicit refusal from the platform proves the post did not go out.
  if (state.requested && error.kind === "transient") {
    error = new PublishError("unknown_outcome", error.message, { code: error.code });
  }

  switch (error.kind) {
    case "validation":
      await settle(deps, job, attempt, { type: "failed", error, counted: true, alert: true });
      deps.log.warn("failed, not retrying", { target: job.targetId, kind: error.kind, error: error.message });
      return;
    case "auth": {
      // One "reconnect" email covers every post that fails on the same dead login.
      await markNeedsReconnect(deps.pool, deps, job.account.id, error.message);
      await settle(deps, job, attempt, { type: "failed", error, counted: true, alert: false });
      deps.log.warn("failed, account needs reconnecting", { target: job.targetId, account: job.account.id });
      return;
    }
    case "transient":
      await retryOrFail(deps, job, attempt, error);
      return;
    case "rate_limit": {
      const until = error.retryAt ?? new Date(Date.now() + 15 * 60_000);
      if (until.getTime() > job.scheduledAt.getTime() + deps.settings.maxLateMs) {
        const final = new PublishError("rate_limit", `${error.message}. The limit would not clear within a day of the post's time`, { code: error.code });
        await settle(deps, job, attempt, { type: "failed", error: final, counted: false, alert: true });
        return;
      }
      // A limit the platform reported holds the whole account. One this worker computed is re-checked per post.
      if (error.code !== "local_limit") {
        await deps.pool.query("update social_accounts set rate_limited_until = $2 where id = $1", [job.account.id, until]);
      }
      await settle(deps, job, attempt, { type: "deferred", error, until });
      deps.log.info("deferred for a platform limit", { target: job.targetId, until: until.toISOString() });
      return;
    }
    case "unknown_outcome":
      await settleUnknown(deps, job, attempt, ctx, error);
      return;
  }
}

/** Publishes one claimed target and records what happened. Never throws for a publish failure. */
export async function processClaim(deps: Deps, claim: Claim): Promise<void> {
  const job = await loadJob(deps, claim);
  if (!job) return;
  const attempt = await openAttempt(deps, job);

  await withHeartbeat(deps, job, async () => {
    const state: ContextState = { requested: false };
    let ctx: PublishContext | null = null;
    try {
      preflight(deps, job);
      if (job.platform === "x") {
        // Instagram's publisher asks Meta for the live quota instead.
        const hit = await nextAllowedAt(deps.pool, job.account, "publish");
        if (hit) throw limitError(job.platform, hit);
      }
      ctx = await makeContext(deps, job, attempt, state);
      const result = await publisherFor(deps, job).publish(job, ctx);
      if (!state.requested) {
        // A publisher that skipped the marker gave up the duplicate protection. Refuse to carry on silently.
        deps.log.error("publisher returned without calling beforePublishCall", { target: job.targetId });
      }
      await settlePublished(deps, job, attempt, result.postId, result.url);
    } catch (e) {
      try {
        await handleFailure(deps, job, attempt, e, state, ctx);
      } catch (inner) {
        // Could not record the outcome (database down). The lease will run out and recovery takes over.
        deps.log.error("could not record a publish outcome", { target: job.targetId, error: errorText(inner) });
      }
    }
  });
}

// ---------------------------------------------------------------------------
// recovery: targets whose worker stopped mid-publish
// ---------------------------------------------------------------------------

/**
 * Deals with a target another worker left in `publishing`.
 *  - No marker: the publish call was never sent. Put it back in the queue.
 *  - Marker set, no outcome: the call may have landed. Check the platform.
 */
export async function recoverClaim(deps: Deps, claim: Claim): Promise<void> {
  const job = await loadJob(deps, claim);
  if (!job) return;

  await withHeartbeat(deps, job, async () => {
    try {
      const { rows } = await deps.pool.query(
        `select id, attempt_no, publish_requested_at from publish_attempts
          where target_id = $1 and outcome is null order by attempt_no desc`,
        [job.targetId],
      );
      const open = rows[0];
      const marked = rows.find((r) => r.publish_requested_at !== null);

      if (marked) {
        deps.log.warn("recovering a publish with no recorded result", { target: job.targetId, attempt: marked.id });
        // Older unmarked attempts never reached the platform.
        await deps.pool.query(
          `update publish_attempts set finished_at = now(), outcome = 'interrupted', error_message = 'The worker stopped before the publish call'
            where target_id = $1 and outcome is null and publish_requested_at is null`,
          [job.targetId],
        );
        const cause = new PublishError("unknown_outcome", "The worker stopped after sending the publish call and before recording the answer", { code: "worker_stopped" });
        await settleUnknown(deps, job, { id: marked.id, no: marked.attempt_no }, null, cause);
        return;
      }

      const attempt: Attempt = open ? { id: open.id, no: open.attempt_no } : await openAttempt(deps, job);
      const interrupted = await deps.pool.query("select count(*)::int as n from publish_attempts where target_id = $1 and outcome = 'interrupted'", [job.targetId]);
      if (interrupted.rows[0].n >= deps.settings.maxInterruptions) {
        const error = new PublishError("transient", `The worker stopped ${interrupted.rows[0].n + 1} times while preparing this post`, { code: "worker_stopped" });
        await settle(deps, job, attempt, { type: "failed", error, counted: false, alert: true });
        return;
      }
      await settle(deps, job, attempt, { type: "interrupted", message: "The worker stopped before the publish call. Nothing was sent, so the post went back in the queue" });
      deps.log.info("requeued an interrupted post", { target: job.targetId });
    } catch (e) {
      deps.log.error("recovery failed, will try again", { target: job.targetId, error: errorText(e) });
    }
  });
}
