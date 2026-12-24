import type { Deps } from "./types";

export type Claim = { targetId: string; claim: string };

type ClaimDeps = Pick<Deps, "pool" | "workerId" | "settings">;

/**
 * Claims due targets for this worker.
 *
 * SELECT ... FOR UPDATE SKIP LOCKED means two workers running this at the
 * same moment never get the same row: the second skips rows the first has
 * locked, and once the first commits, the row is no longer `scheduled`, which
 * Postgres re-checks before locking. Each claim gets its own token, and every
 * later write to the target is conditional on that token.
 */
export async function claimDue(deps: ClaimDeps, limit: number): Promise<Claim[]> {
  if (limit <= 0) return [];
  const { rows } = await deps.pool.query(
    `with due as (
       select t.id
         from post_targets t
         join social_accounts a on a.id = t.account_id
        where t.status = 'scheduled'
          and t.scheduled_at <= now()
          and (t.next_attempt_at is null or t.next_attempt_at <= now())
          and (a.rate_limited_until is null or a.rate_limited_until <= now())
        order by greatest(t.scheduled_at, coalesce(t.next_attempt_at, t.scheduled_at)), t.id
        limit $1
        for update of t skip locked
     )
     update post_targets t
        set status = 'publishing',
            claimed_by = $2 || ':' || gen_random_uuid()::text,
            claimed_at = now(),
            lease_expires_at = now() + ($3::bigint * interval '1 millisecond')
       from due
      where t.id = due.id
      returning t.id, t.claimed_by`,
    [limit, deps.workerId, deps.settings.leaseMs],
  );
  return rows.map((r) => ({ targetId: r.id, claim: r.claimed_by }));
}

/**
 * Takes over targets whose worker stopped: still `publishing`, lease run out.
 * The same SKIP LOCKED rule applies, so one worker recovers each.
 */
export async function claimStale(deps: ClaimDeps, limit: number): Promise<Claim[]> {
  if (limit <= 0) return [];
  const { rows } = await deps.pool.query(
    `with stale as (
       select id from post_targets
        where status = 'publishing' and lease_expires_at < now()
        order by lease_expires_at
        limit $1
        for update skip locked
     )
     update post_targets t
        set claimed_by = $2 || ':' || gen_random_uuid()::text,
            claimed_at = now(),
            lease_expires_at = now() + ($3::bigint * interval '1 millisecond')
       from stale
      where t.id = stale.id
      returning t.id, t.claimed_by`,
    [limit, deps.workerId, deps.settings.leaseMs],
  );
  return rows.map((r) => ({ targetId: r.id, claim: r.claimed_by }));
}

/** Milliseconds until the next target can be claimed, or null if nothing is waiting. */
export async function msUntilNextDue(deps: Pick<Deps, "pool">): Promise<number | null> {
  const { rows } = await deps.pool.query(
    `select extract(epoch from (min(greatest(
              t.scheduled_at,
              coalesce(t.next_attempt_at, t.scheduled_at),
              coalesce(a.rate_limited_until, t.scheduled_at))) - now())) * 1000 as ms
       from post_targets t join social_accounts a on a.id = t.account_id
      where t.status = 'scheduled'`,
  );
  return rows[0]?.ms == null ? null : Math.max(0, Number(rows[0].ms));
}
