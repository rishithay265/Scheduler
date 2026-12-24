// Instagram API with Unified Login (graph.facebook.com). Meta stopped offering
// "Instagram Login" to new apps in late 2026: a new app signs people in
// through a Facebook Login for Business configuration and receives a
// system-user access token. Endpoints, permissions and limits are documented,
// with links, in docs/platform-limits.md.
// Meta takes the token as a parameter, so URLs here must never be logged.

import { NetworkError, PublishError, httpRequest, type FetchLike, type HttpResult } from "./errors";

const VERSION = process.env.INSTAGRAM_GRAPH_VERSION ?? "v27.0";
const GRAPH = `https://graph.facebook.com/${VERSION}`;
// The same address as the "Login URL" Meta's app dashboard generates.
const AUTHORIZE_URL = "https://www.facebook.com/dialog/oauth";

export type MetaAppConfig = { appId: string; appSecret: string };
/** expiresAt is null for a token set to never expire, which is the configuration's default. */
export type InstagramToken = { accessToken: string; expiresAt: Date | null };
export type InstagramAccount = { id: string; username: string; name: string | null; avatarUrl: string | null };
export type TokenInfo = { valid: boolean; scopes: string[]; expiresAt: Date | null };
export type ContainerStatus = "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED";

type Phase = "safe" | "publish";

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

/**
 * The login page. The configuration (config_id) carries the permissions and
 * the token type, so no scope is sent.
 */
export function igAuthorizeUrl(opts: { appId: string; configId: string; redirectUri: string; state: string }): string {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("client_id", opts.appId);
  u.searchParams.set("config_id", opts.configId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("override_default_response_type", "true");
  u.searchParams.set("state", opts.state);
  // Meta's own link asks for a fresh login each time, which is also what lets
  // a person pick a different set of accounts when connecting again.
  u.searchParams.set("prompt", "login");
  return u.toString();
}

function parseToken(res: HttpResult, now: Date): InstagramToken {
  const body = res.json as { access_token?: string; expires_in?: number } | null;
  if (!body?.access_token) throw new PublishError("transient", "Meta returned a token response with no access token");
  // No expires_in means the configuration issues tokens that never expire.
  const expiresAt = body.expires_in && body.expires_in > 0 ? new Date(now.getTime() + body.expires_in * 1000) : null;
  return { accessToken: body.access_token, expiresAt };
}

/** The login code for a system-user access token. The redirect URI must match the one the login used. */
export async function igExchangeCode(
  app: MetaAppConfig,
  opts: { code: string; redirectUri: string },
  fetchImpl: FetchLike = fetch,
  now = new Date(),
): Promise<InstagramToken> {
  const u = new URL(`${GRAPH}/oauth/access_token`);
  u.searchParams.set("client_id", app.appId);
  u.searchParams.set("client_secret", app.appSecret);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("code", opts.code.replace(/#_$/, ""));
  return parseToken(await call(fetchImpl, u.toString(), { timeoutMs: 15_000 }, "safe", "exchanging the login code"), now);
}

/**
 * What Meta says about a token: whether it is valid, which permissions the
 * person granted, and when it expires (never, for the default configuration).
 */
export async function igInspectToken(app: MetaAppConfig, token: string, fetchImpl: FetchLike = fetch): Promise<TokenInfo> {
  const u = new URL(`${GRAPH}/debug_token`);
  u.searchParams.set("input_token", token);
  u.searchParams.set("access_token", `${app.appId}|${app.appSecret}`);
  const res = await call(fetchImpl, u.toString(), { timeoutMs: 15_000 }, "safe", "checking the granted permissions");
  const d = (res.json as { data?: { is_valid?: boolean; scopes?: string[]; expires_at?: number } } | null)?.data;
  if (!d) throw new PublishError("transient", "Meta returned no details for the token");
  return { valid: d.is_valid !== false, scopes: d.scopes ?? [], expiresAt: d.expires_at && d.expires_at > 0 ? new Date(d.expires_at * 1000) : null };
}

/**
 * Renews a token that expires (a configuration set to 60 days). A token set
 * to never expire needs no renewal and is never passed here.
 */
export async function igRefreshToken(app: MetaAppConfig, token: string, fetchImpl: FetchLike = fetch, now = new Date()): Promise<InstagramToken> {
  const u = new URL(`${GRAPH}/oauth/access_token`);
  u.searchParams.set("grant_type", "fb_exchange_token");
  u.searchParams.set("client_id", app.appId);
  u.searchParams.set("client_secret", app.appSecret);
  u.searchParams.set("set_token_expires_in_60_days", "true");
  u.searchParams.set("fb_exchange_token", token);
  return parseToken(await call(fetchImpl, u.toString(), { timeoutMs: 15_000 }, "safe", "refreshing the token"), now);
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

type GraphError = {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  is_transient?: boolean;
  error_user_msg?: string;
  error_user_title?: string;
};

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);
const AUTH_CODES = new Set([190, 102, 10, 200]);

export function igErrorFromResponse(res: HttpResult, phase: Phase, what: string, now = new Date()): PublishError {
  const body = res.json as { error?: GraphError; error_message?: string; error_type?: string; code?: number } | null;
  const err = body?.error;
  const msg = err?.error_user_msg ?? err?.message ?? body?.error_message ?? (res.text ? res.text.slice(0, 200) : `HTTP ${res.status}`);
  const code = err?.code ?? body?.code ?? res.status;
  const label = err?.error_subcode ? `${code}/${err.error_subcode}` : String(code);

  if (res.status === 401 || (err?.code != null && AUTH_CODES.has(err.code)) || err?.type === "OAuthException" && err.code === 190) {
    return new PublishError("auth", `Instagram rejected the account's token while ${what}: ${msg}`, { code: label });
  }
  // Code 9 with subcode 2207042 is the daily publishing limit.
  if ((err?.code != null && RATE_LIMIT_CODES.has(err.code)) || err?.error_subcode === 2207042 || res.status === 429) {
    return new PublishError("rate_limit", `Instagram limit hit while ${what}: ${msg}`, {
      code: label,
      retryAt: new Date(now.getTime() + 30 * 60_000),
    });
  }
  if (res.status >= 500 || err?.is_transient || err?.code === 1 || err?.code === 2) {
    return new PublishError(phase === "publish" ? "unknown_outcome" : "transient", `Instagram had a temporary problem while ${what}: ${msg}`, {
      code: label,
    });
  }
  return new PublishError("validation", `Instagram refused ${what}: ${msg}`, { code: label });
}

async function call(fetchImpl: FetchLike, url: string, init: RequestInit & { timeoutMs?: number }, phase: Phase, what: string): Promise<HttpResult> {
  let res: HttpResult;
  try {
    res = await httpRequest(fetchImpl, url, init);
  } catch (e) {
    if (e instanceof NetworkError) {
      throw new PublishError(phase === "publish" ? "unknown_outcome" : "transient", `${e.message} while ${what}`, { cause: e });
    }
    throw e;
  }
  if (res.status >= 200 && res.status < 300 && !(res.json as { error?: unknown } | null)?.error) return res;
  throw igErrorFromResponse(res, phase, what);
}

const get = (fetchImpl: FetchLike, path: string, token: string, params: Record<string, string>, what: string) => {
  const u = new URL(`${GRAPH}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("access_token", token);
  return call(fetchImpl, u.toString(), { timeoutMs: 20_000 }, "safe", what);
};

const post = (fetchImpl: FetchLike, path: string, token: string, params: Record<string, string>, phase: Phase, what: string, timeoutMs = 30_000) =>
  call(
    fetchImpl,
    `${GRAPH}${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, access_token: token }).toString(),
      timeoutMs,
    },
    phase,
    what,
  );

// ---------------------------------------------------------------------------
// reads
// ---------------------------------------------------------------------------

/**
 * The Instagram accounts the person gave this app access to at login. One
 * login can grant several. The id is the one every publishing call uses.
 */
export async function igListAccounts(token: string, fetchImpl: FetchLike = fetch): Promise<InstagramAccount[]> {
  type Row = { id?: string; username?: string; name?: string; profile_picture_url?: string };
  const out: InstagramAccount[] = [];
  let after: string | null = null;
  for (let page = 0; page < 10; page++) {
    const params: Record<string, string> = { fields: "id,username,name,profile_picture_url", limit: "100" };
    if (after) params.after = after;
    const res = await get(fetchImpl, "/me/assigned_instagram_accounts", token, params, "listing the Instagram accounts");
    const body = res.json as { data?: Row[]; paging?: { cursors?: { after?: string }; next?: string } } | null;
    for (const r of body?.data ?? []) {
      if (r.id && r.username) out.push({ id: String(r.id), username: r.username, name: r.name ?? null, avatarUrl: r.profile_picture_url ?? null });
    }
    after = body?.paging?.next ? (body.paging.cursors?.after ?? null) : null;
    if (!after) break;
  }
  return out;
}

/** Meta's own count of posts published through the API in the last 24 hours, and the cap. */
export async function igPublishingLimit(igUserId: string, token: string, fetchImpl: FetchLike = fetch): Promise<{ used: number; total: number | null }> {
  const res = await get(fetchImpl, `/${igUserId}/content_publishing_limit`, token, { fields: "quota_usage,config" }, "reading the publishing limit");
  const row = (res.json as { data?: { quota_usage?: number; config?: { quota_total?: number } }[] } | null)?.data?.[0];
  return { used: row?.quota_usage ?? 0, total: row?.config?.quota_total ?? null };
}

export async function igContainerStatus(
  containerId: string,
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ status: ContainerStatus; detail: string | null }> {
  const res = await get(fetchImpl, `/${containerId}`, token, { fields: "status_code,status" }, "checking the media container");
  const d = res.json as { status_code?: ContainerStatus; status?: string } | null;
  if (!d?.status_code) throw new PublishError("transient", "Instagram returned no status for the media container");
  return { status: d.status_code, detail: d.status ?? null };
}

export type InstagramMediaSummary = { id: string; caption: string | null; permalink: string | null; timestamp: string | null };

export async function igRecentMedia(igUserId: string, token: string, fetchImpl: FetchLike = fetch): Promise<InstagramMediaSummary[]> {
  const res = await get(fetchImpl, `/${igUserId}/media`, token, { fields: "id,caption,permalink,timestamp", limit: "10" }, "reading recent posts");
  const data = (res.json as { data?: { id: string; caption?: string; permalink?: string; timestamp?: string }[] } | null)?.data ?? [];
  return data.map((m) => ({ id: m.id, caption: m.caption ?? null, permalink: m.permalink ?? null, timestamp: m.timestamp ?? null }));
}

export async function igPermalink(mediaId: string, token: string, fetchImpl: FetchLike = fetch): Promise<string | null> {
  const res = await get(fetchImpl, `/${mediaId}`, token, { fields: "permalink" }, "reading the post link");
  return (res.json as { permalink?: string } | null)?.permalink ?? null;
}

// ---------------------------------------------------------------------------
// writes
// ---------------------------------------------------------------------------

/** Creates a media container. Safe to repeat: a container nobody publishes just expires. */
export async function igCreateContainer(igUserId: string, token: string, params: Record<string, string>, fetchImpl: FetchLike = fetch): Promise<string> {
  const res = await post(fetchImpl, `/${igUserId}/media`, token, params, "safe", "creating the media container", 60_000);
  const id = (res.json as { id?: string } | null)?.id;
  if (!id) throw new PublishError("transient", "Instagram did not return a container id");
  return id;
}

/** Publishes a container: the one call that cannot be undone. A container publishes at most once. */
export async function igPublishContainer(
  igUserId: string,
  token: string,
  containerId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 60_000,
): Promise<string> {
  const res = await post(fetchImpl, `/${igUserId}/media_publish`, token, { creation_id: containerId }, "publish", "publishing the post", timeoutMs);
  const id = (res.json as { id?: string } | null)?.id;
  if (!id) throw new PublishError("unknown_outcome", "Instagram answered the publish call without a media id");
  return id;
}
