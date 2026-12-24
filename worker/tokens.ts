// Reading and refreshing OAuth tokens. Tokens are decrypted here and passed
// to the platform clients. They are never logged and never returned to a browser.

import { decrypt, encrypt } from "../src/lib/crypto";
import { PublishError, errorText } from "../src/lib/platforms/errors";
import { igRefreshToken } from "../src/lib/platforms/instagram";
import { INSTAGRAM_LIMITS, X_LIMITS, type Platform } from "../src/lib/platforms/limits";
import { xRefreshToken } from "../src/lib/platforms/x";
import { markNeedsReconnect } from "./alerts";
import type { Deps } from "./types";

type TokenRow = {
  account_id: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  access_expires_at: Date | null;
  access_issued_at: Date;
  token_version: number;
};

type Account = { id: string; platform: Platform };
type Mode = "publish" | "keepalive";
type NewTokens = { access: string; refresh: string | null; expiresAt: Date | null };
type TokenDeps = Pick<Deps, "pool" | "key" | "fetch" | "apps" | "log" | "appUrl" | "sleep">;

export function needsRefresh(platform: Platform, row: Pick<TokenRow, "access_expires_at" | "access_issued_at" | "refresh_token_enc">, mode: Mode, now = Date.now()): boolean {
  const expires = row.access_expires_at?.getTime() ?? null;
  const age = now - row.access_issued_at.getTime();
  if (platform === "x") {
    if (!row.refresh_token_enc) return false;
    if (expires !== null && expires - now < X_LIMITS.accessTokenRefreshBeforeExpiryMs) return true;
    return mode === "keepalive" && age > X_LIMITS.keepAliveRefreshMs;
  }
  // Instagram's default token never expires, so there is nothing to renew.
  if (expires === null) return false;
  // One that does expire is renewed in its last 15 days, at most once a day.
  if (age < INSTAGRAM_LIMITS.tokenMinAgeForRefreshMs) return false;
  return expires - now < INSTAGRAM_LIMITS.tokenRefreshBeforeExpiryMs;
}

function open(deps: Pick<Deps, "key">, payload: string, accountId: string): string {
  try {
    return decrypt(payload, accountId, deps.key);
  } catch {
    throw new PublishError("auth", "The saved login could not be read. TOKEN_ENCRYPTION_KEY may have changed since the account was connected", {
      code: "token_unreadable",
    });
  }
}

const isExpired = (row: TokenRow, now = Date.now()) => row.access_expires_at !== null && row.access_expires_at.getTime() <= now;

/** The account's access token, refreshed first if it is close to expiry. */
export async function getAccessToken(deps: TokenDeps, account: Account): Promise<string> {
  const { rows } = await deps.pool.query<TokenRow>("select * from social_account_tokens where account_id = $1", [account.id]);
  const row = rows[0];
  if (!row) {
    await markNeedsReconnect(deps.pool, deps, account.id, "There is no saved login for this account");
    throw new PublishError("auth", "There is no saved login for this account", { code: "no_token" });
  }
  if (!needsRefresh(account.platform, row, "publish")) {
    if (isExpired(row)) return failAuth(deps, account, "The saved login has expired and cannot be renewed");
    return open(deps, row.access_token_enc, account.id);
  }
  return refreshAccount(deps, account, "publish");
}

async function failAuth(deps: TokenDeps, account: Account, reason: string, code = "token_expired"): Promise<never> {
  await markNeedsReconnect(deps.pool, deps, account.id, reason);
  throw new PublishError("auth", reason, { code });
}

async function requestNewTokens(deps: TokenDeps, account: Account, row: TokenRow): Promise<NewTokens> {
  if (account.platform === "x") {
    if (!deps.apps.x) throw new PublishError("validation", "X_CLIENT_ID and X_CLIENT_SECRET are not set on the worker, so the X login cannot be renewed", { code: "not_configured" });
    const set = await xRefreshToken(deps.apps.x, open(deps, row.refresh_token_enc!, account.id), deps.fetch);
    return { access: set.accessToken, refresh: set.refreshToken, expiresAt: set.expiresAt };
  }
  if (isExpired(row)) throw new PublishError("auth", "The Instagram login expired before it could be renewed", { code: "token_expired" });
  if (!deps.apps.instagram) throw new PublishError("validation", "META_APP_ID and META_APP_SECRET are not set on the worker, so the Instagram login cannot be renewed", { code: "not_configured" });
  const tok = await igRefreshToken(deps.apps.instagram, open(deps, row.access_token_enc, account.id), deps.fetch);
  return { access: tok.accessToken, refresh: null, expiresAt: tok.expiresAt };
}

const SAVE_SQL = `
  with t as (
    update social_account_tokens
       set access_token_enc = $2,
           refresh_token_enc = coalesce($3, refresh_token_enc),
           access_expires_at = $4,
           access_issued_at = now(),
           token_version = token_version + 1
     where account_id = $1 and token_version = $5
     returning account_id
  )
  update social_accounts a
     set access_expires_at = $4, last_refreshed_at = now()
    from t where a.id = t.account_id
  returning a.id`;

/**
 * Refreshes one account's token.
 *
 * X rotates the refresh token on every use, so two workers refreshing at once
 * would leave one of them holding a dead token. The token row is locked for
 * the whole exchange: a second worker waits, then sees the new token and
 * skips its own refresh. The new access and refresh tokens are written in one
 * statement and committed together, so the stored pair always matches.
 */
export async function refreshAccount(deps: TokenDeps, account: Account, mode: Mode): Promise<string> {
  const client = await deps.pool.connect();
  let row: TokenRow | undefined;
  let fresh: NewTokens | null = null;
  try {
    await client.query("begin");
    row = (await client.query<TokenRow>("select * from social_account_tokens where account_id = $1 for update", [account.id])).rows[0];
    if (!row) throw new PublishError("auth", "There is no saved login for this account", { code: "no_token" });

    // Another worker may have refreshed while this one waited for the lock.
    if (!needsRefresh(account.platform, row, mode)) {
      await client.query("commit");
      return open(deps, row.access_token_enc, account.id);
    }

    fresh = await requestNewTokens(deps, account, row);
    const params = [
      account.id,
      encrypt(fresh.access, account.id, deps.key),
      fresh.refresh ? encrypt(fresh.refresh, account.id, deps.key) : null,
      fresh.expiresAt,
      row.token_version,
    ];
    await client.query(SAVE_SQL, params);
    await client.query("commit");
    deps.log.info("token refreshed", { account: account.id, platform: account.platform, mode });
    return fresh.access;
  } catch (e) {
    await client.query("rollback").catch(() => {});

    if (fresh && row) {
      // The platform has already replaced the token and the save failed. The
      // old refresh token is dead, so keep trying to store the new pair.
      const saved = await saveWithRetry(deps, account, row, fresh);
      if (saved) return fresh.access;
      deps.log.error("could not save a refreshed token", { account: account.id, error: errorText(e) });
      throw new PublishError("transient", "The database was unreachable while saving a renewed login", { code: "token_save_failed", cause: e });
    }

    if (e instanceof PublishError && e.kind === "auth") {
      await markNeedsReconnect(deps.pool, deps, account.id, e.message).catch(() => {});
      throw e;
    }
    // The refresh failed for a passing reason. The current token may still be good for this publish.
    if (row && !isExpired(row, Date.now() + 60_000) && mode === "publish") {
      deps.log.warn("token refresh failed, using the current token", { account: account.id, error: errorText(e) });
      return open(deps, row.access_token_enc, account.id);
    }
    if (e instanceof PublishError) throw e;
    throw new PublishError("transient", `Could not renew the login: ${errorText(e)}`, { cause: e });
  } finally {
    client.release();
  }
}

async function saveWithRetry(deps: TokenDeps, account: Account, row: TokenRow, fresh: NewTokens): Promise<boolean> {
  const params = [
    account.id,
    encrypt(fresh.access, account.id, deps.key),
    fresh.refresh ? encrypt(fresh.refresh, account.id, deps.key) : null,
    fresh.expiresAt,
    row.token_version,
  ];
  for (const wait of [200, 1000, 5000]) {
    try {
      await deps.pool.query(SAVE_SQL, params);
      return true;
    } catch {
      await deps.sleep(wait);
    }
  }
  return false;
}

/**
 * Renews tokens that are due whether or not a post is waiting: X weekly so the
 * refresh token stays alive, and an Instagram token that expires in its last
 * 15 days. Instagram tokens set to never expire are left alone.
 */
export async function refreshDueTokens(deps: TokenDeps, limit = 50): Promise<{ refreshed: number; failed: number }> {
  const { rows } = await deps.pool.query(
    `select a.id, a.platform
       from social_accounts a join social_account_tokens t on t.account_id = a.id
      where a.status = 'active'
        and (
          (a.platform = 'x' and t.refresh_token_enc is not null
             and t.access_issued_at < now() - ($1::bigint * interval '1 millisecond'))
          or (a.platform = 'instagram'
             and t.access_issued_at < now() - ($2::bigint * interval '1 millisecond')
             and t.access_expires_at is not null and t.access_expires_at < now() + ($3::bigint * interval '1 millisecond'))
        )
      order by t.access_expires_at nulls first
      limit $4`,
    [X_LIMITS.keepAliveRefreshMs, INSTAGRAM_LIMITS.tokenMinAgeForRefreshMs, INSTAGRAM_LIMITS.tokenRefreshBeforeExpiryMs, limit],
  );
  let refreshed = 0;
  let failed = 0;
  for (const a of rows) {
    try {
      await refreshAccount(deps, { id: a.id, platform: a.platform }, "keepalive");
      refreshed++;
    } catch (e) {
      failed++;
      deps.log.warn("scheduled token refresh failed", { account: a.id, error: errorText(e) });
    }
  }
  return { refreshed, failed };
}
