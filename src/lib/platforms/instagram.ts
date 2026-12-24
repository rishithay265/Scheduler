// Instagram API with Instagram Login (graph.instagram.com). Endpoints, scopes
// and limits are documented, with links, in docs/platform-limits.md.
// Instagram takes the token as a parameter, so URLs here must never be logged.

import { NetworkError, PublishError, httpRequest, type FetchLike, type HttpResult } from "./errors";
import { INSTAGRAM_LIMITS } from "./limits";

const VERSION = process.env.INSTAGRAM_GRAPH_VERSION ?? "v27.0";
const GRAPH = `https://graph.instagram.com/${VERSION}`;
const GRAPH_UNVERSIONED = "https://graph.instagram.com";
const AUTHORIZE_URL = "https://www.instagram.com/oauth/authorize";
const CODE_EXCHANGE_URL = "https://api.instagram.com/oauth/access_token";

export type InstagramAppConfig = { appId: string; appSecret: string };
export type InstagramToken = { accessToken: string; expiresAt: Date };
export type InstagramUser = { id: string; username: string; name: string | null; accountType: string | null; avatarUrl: string | null };
export type ContainerStatus = "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED";

type Phase = "safe" | "publish";

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

export function igAuthorizeUrl(opts: { appId: string; redirectUri: string; state: string }): string {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("client_id", opts.appId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", INSTAGRAM_LIMITS.scopes.join(","));
  u.searchParams.set("state", opts.state);
  return u.toString();
}

/** Step 2 of Business Login: the auth code for a short-lived token. */
export async function igExchangeCode(
  app: InstagramAppConfig,
  opts: { code: string; redirectUri: string },
  fetchImpl: FetchLike = fetch,
): Promise<{ accessToken: string; userId: string }> {
  const res = await call(
    fetchImpl,
    CODE_EXCHANGE_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: app.appId,
        client_secret: app.appSecret,
        grant_type: "authorization_code",
        redirect_uri: opts.redirectUri,
        // Instagram appends "#_" to the redirect. It is not part of the code.
        code: opts.code.replace(/#_$/, ""),
      }).toString(),
      timeoutMs: 15_000,
    },
    "safe",
    "exchanging the login code",
  );
  type Shape = { access_token?: string; user_id?: string | number };
  const body = res.json as (Shape & { data?: Shape[] }) | null;
  const item = body?.data?.[0] ?? body;
  if (!item?.access_token || item.user_id == null) throw new PublishError("transient", "Instagram returned no token for the login code");
  return { accessToken: item.access_token, userId: String(item.user_id) };
}

function parseLongLived(res: HttpResult, now: Date): InstagramToken {
  const body = res.json as { access_token?: string; expires_in?: number } | null;
  if (!body?.access_token) throw new PublishError("transient", "Instagram returned a token response with no access token");
  const seconds = body.expires_in ?? INSTAGRAM_LIMITS.tokenLifetimeMs / 1000;
  return { accessToken: body.access_token, expiresAt: new Date(now.getTime() + seconds * 1000) };
}

/** Step 3: a short-lived token for one that lasts about 60 days. */
export async function igLongLivedToken(app: InstagramAppConfig, shortToken: string, fetchImpl: FetchLike = fetch, now = new Date()): Promise<InstagramToken> {
  const u = new URL(`${GRAPH_UNVERSIONED}/access_token`);
  u.searchParams.set("grant_type", "ig_exchange_token");
  u.searchParams.set("client_secret", app.appSecret);
  u.searchParams.set("access_token", shortToken);
  return parseLongLived(await call(fetchImpl, u.toString(), { timeoutMs: 15_000 }, "safe", "getting a long-lived token"), now);
}

/** Extends a long-lived token by 60 days. The token must be at least a day old and not expired. */
export async function igRefreshToken(token: string, fetchImpl: FetchLike = fetch, now = new Date()): Promise<InstagramToken> {
  const u = new URL(`${GRAPH_UNVERSIONED}/refresh_access_token`);
  u.searchParams.set("grant_type", "ig_refresh_token");
  u.searchParams.set("access_token", token);
  return parseLongLived(await call(fetchImpl, u.toString(), { timeoutMs: 15_000 }, "safe", "refreshing the token"), now);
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

export async function igGetMe(token: string, fetchImpl: FetchLike = fetch): Promise<InstagramUser> {
  const res = await get(fetchImpl, "/me", token, { fields: "user_id,username,name,account_type,profile_picture_url" }, "reading the profile");
  const d = res.json as { user_id?: string | number; id?: string; username?: string; name?: string; account_type?: string; profile_picture_url?: string } | null;
  const id = d?.user_id ?? d?.id;
  if (id == null || !d?.username) throw new PublishError("transient", "Instagram returned a profile with no id");
  return { id: String(id), username: d.username, name: d.name ?? null, accountType: d.account_type ?? null, avatarUrl: d.profile_picture_url ?? null };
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
