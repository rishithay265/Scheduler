// X API v2 client. Endpoints, scopes and limits are documented, with links,
// in docs/platform-limits.md. Nothing here logs a token.

import { NetworkError, PublishError, httpRequest, type FetchLike, type HttpResult } from "./errors";
import { X_LIMITS, type MediaKind } from "./limits";

const API = "https://api.x.com";
const AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
const TOKEN_URL = `${API}/2/oauth2/token`;

export type XAppConfig = { clientId: string; clientSecret: string };

export type XTokenSet = {
  accessToken: string;
  /** Null when X did not send a new one. Keep the old one in that case. */
  refreshToken: string | null;
  expiresAt: Date;
  scopes: string[];
};

export type XUser = { id: string; username: string; name: string | null; avatarUrl: string | null };

export type MediaSource = {
  filename: string;
  mimeType: string;
  kind: MediaKind;
  sizeBytes: number;
  /** Bytes [start, end) of the file. */
  read: (start: number, end: number) => Promise<Uint8Array>;
};

type Sleep = (ms: number) => Promise<void>;

/** Where in the flow a call sits. Only the create-post call can leave a post behind. */
type Phase = "safe" | "publish";

// ---------------------------------------------------------------------------
// OAuth 2.0 with PKCE
// ---------------------------------------------------------------------------

export function xAuthorizeUrl(opts: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", opts.clientId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("scope", X_LIMITS.scopes.join(" "));
  u.searchParams.set("state", opts.state);
  u.searchParams.set("code_challenge", opts.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

function basicAuth(app: XAppConfig): string {
  return `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`;
}

function parseTokenSet(res: HttpResult, now: Date): XTokenSet {
  const body = res.json as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string } | null;
  if (!body?.access_token) throw new PublishError("transient", "X returned a token response with no access token");
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    expiresAt: new Date(now.getTime() + (body.expires_in ?? 7200) * 1000),
    scopes: body.scope ? body.scope.split(" ") : [],
  };
}

async function tokenRequest(app: XAppConfig, params: Record<string, string>, fetchImpl: FetchLike, now: Date): Promise<XTokenSet> {
  let res: HttpResult;
  try {
    res = await httpRequest(fetchImpl, TOKEN_URL, {
      method: "POST",
      headers: { Authorization: basicAuth(app), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
      timeoutMs: 15_000,
    });
  } catch (e) {
    throw new PublishError("transient", `Could not reach X to get a token: ${(e as Error).message}`, { cause: e });
  }
  if (res.status >= 200 && res.status < 300) return parseTokenSet(res, now);
  const body = res.json as { error?: string; error_description?: string } | null;
  const detail = body?.error_description ?? body?.error ?? `HTTP ${res.status}`;
  if (res.status >= 500 || res.status === 429) throw new PublishError("transient", `X token endpoint: ${detail}`, { code: res.status });
  if (body?.error === "invalid_client" || res.status === 401) {
    // The app's own credentials are wrong. That is a server setting, not a reason to make the user reconnect.
    throw new PublishError("validation", "X rejected this app's client ID or secret. Check X_CLIENT_ID and X_CLIENT_SECRET", { code: "invalid_client" });
  }
  // 400 invalid_grant / invalid_request: the grant is dead.
  throw new PublishError("auth", `X refused the token request: ${detail}`, { code: body?.error ?? res.status });
}

export function xExchangeCode(
  app: XAppConfig,
  opts: { code: string; codeVerifier: string; redirectUri: string },
  fetchImpl: FetchLike = fetch,
  now = new Date(),
): Promise<XTokenSet> {
  return tokenRequest(
    app,
    { grant_type: "authorization_code", code: opts.code, redirect_uri: opts.redirectUri, code_verifier: opts.codeVerifier },
    fetchImpl,
    now,
  );
}

/** Trades a refresh token for a new pair. Treat the old refresh token as dead once this is sent. */
export function xRefreshToken(app: XAppConfig, refreshToken: string, fetchImpl: FetchLike = fetch, now = new Date()): Promise<XTokenSet> {
  return tokenRequest(app, { grant_type: "refresh_token", refresh_token: refreshToken }, fetchImpl, now);
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

function messageOf(res: HttpResult): string {
  const b = res.json as
    | { detail?: string; title?: string; errors?: { message?: string; detail?: string }[]; error?: string; error_description?: string }
    | null;
  return (
    b?.detail ??
    b?.errors?.[0]?.message ??
    b?.errors?.[0]?.detail ??
    b?.title ??
    b?.error_description ??
    b?.error ??
    (res.text ? res.text.slice(0, 200) : `HTTP ${res.status}`)
  );
}

function resetTime(res: HttpResult, now: Date): Date {
  const reset = Number(res.headers.get("x-rate-limit-reset"));
  if (Number.isFinite(reset) && reset > 0) return new Date(Math.max(reset * 1000, now.getTime() + 1000));
  return new Date(now.getTime() + 15 * 60_000);
}

/** Turns a non-2xx response into the error the worker's retry policy understands. */
export function xErrorFromResponse(res: HttpResult, phase: Phase, what: string, now = new Date()): PublishError {
  const msg = messageOf(res);
  const title = (res.json as { title?: string } | null)?.title ?? "";
  const billing = /credit|usage ?cap|spend|billing|payment/i.test(`${title} ${msg}`);

  if (res.status === 401) return new PublishError("auth", `X rejected the account's token while ${what}: ${msg}`, { code: 401 });
  if (res.status === 402 || (billing && (res.status === 429 || res.status === 403))) {
    return new PublishError("validation", `X API credits or spending limit are used up: ${msg}`, { code: res.status });
  }
  if (res.status === 429) {
    return new PublishError("rate_limit", `X rate limit hit while ${what}`, { code: 429, retryAt: resetTime(res, now) });
  }
  if (res.status >= 500) {
    return new PublishError(phase === "publish" ? "unknown_outcome" : "transient", `X returned ${res.status} while ${what}: ${msg}`, {
      code: res.status,
    });
  }
  return new PublishError("validation", `X refused ${what}: ${msg}`, { code: res.status });
}

async function call(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit & { timeoutMs?: number },
  phase: Phase,
  what: string,
): Promise<HttpResult> {
  let res: HttpResult;
  try {
    res = await httpRequest(fetchImpl, url, init);
  } catch (e) {
    if (e instanceof NetworkError) {
      throw new PublishError(phase === "publish" ? "unknown_outcome" : "transient", `${e.message} while ${what}`, { cause: e });
    }
    throw e;
  }
  if (res.status >= 200 && res.status < 300) return res;
  throw xErrorFromResponse(res, phase, what);
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// ---------------------------------------------------------------------------
// reads
// ---------------------------------------------------------------------------

export async function xGetMe(token: string, fetchImpl: FetchLike = fetch): Promise<XUser> {
  const res = await call(fetchImpl, `${API}/2/users/me?user.fields=profile_image_url,name,username`, { headers: bearer(token) }, "safe", "reading the profile");
  const d = (res.json as { data?: { id?: string; username?: string; name?: string; profile_image_url?: string } } | null)?.data;
  if (!d?.id || !d.username) throw new PublishError("transient", "X returned a profile with no id");
  return { id: d.id, username: d.username, name: d.name ?? null, avatarUrl: d.profile_image_url ?? null };
}

export type XPostSummary = { id: string; text: string; createdAt: string | null };

/** The account's own recent posts, newest first. Used to check whether a publish with no answer went through. */
export async function xRecentPosts(token: string, userId: string, since: Date, fetchImpl: FetchLike = fetch): Promise<XPostSummary[]> {
  const u = new URL(`${API}/2/users/${encodeURIComponent(userId)}/tweets`);
  u.searchParams.set("max_results", "10");
  u.searchParams.set("start_time", new Date(Math.floor(since.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z"));
  u.searchParams.set("tweet.fields", "created_at");
  u.searchParams.set("exclude", "retweets");
  const res = await call(fetchImpl, u.toString(), { headers: bearer(token), timeoutMs: 20_000 }, "safe", "reading recent posts");
  const data = (res.json as { data?: { id: string; text: string; created_at?: string }[] } | null)?.data ?? [];
  return data.map((p) => ({ id: p.id, text: p.text, createdAt: p.created_at ?? null }));
}

/**
 * Reduces post text to something comparable. X rewrites links to t.co,
 * appends a t.co link for attached media, and escapes &, < and >.
 */
export function normalizePostText(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/https?:\/\/\S+/gi, " ")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// media upload (chunked)
// ---------------------------------------------------------------------------

const CATEGORY: Record<MediaKind, string> = { image: "tweet_image", gif: "tweet_gif", video: "tweet_video" };

export async function xUploadMedia(
  token: string,
  source: MediaSource,
  fetchImpl: FetchLike = fetch,
  sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string> {
  const what = `uploading ${source.filename}`;
  const init = await call(
    fetchImpl,
    `${API}/2/media/upload/initialize`,
    {
      method: "POST",
      headers: { ...bearer(token), "Content-Type": "application/json" },
      body: JSON.stringify({ media_type: source.mimeType, total_bytes: source.sizeBytes, media_category: CATEGORY[source.kind] }),
    },
    "safe",
    what,
  );
  const mediaId = (init.json as { data?: { id?: string } } | null)?.data?.id;
  if (!mediaId) throw new PublishError("transient", `X did not return a media id while ${what}`);

  let segment = 0;
  for (let offset = 0; offset < source.sizeBytes; offset += X_LIMITS.chunkBytes) {
    const end = Math.min(offset + X_LIMITS.chunkBytes, source.sizeBytes);
    const bytes = await source.read(offset, end);
    const form = new FormData();
    form.set("segment_index", String(segment));
    form.set("media", new Blob([bytes as BlobPart], { type: "application/octet-stream" }), "chunk");
    await call(
      fetchImpl,
      `${API}/2/media/upload/${mediaId}/append`,
      { method: "POST", headers: bearer(token), body: form, timeoutMs: 120_000 },
      "safe",
      what,
    );
    segment++;
  }

  const fin = await call(fetchImpl, `${API}/2/media/upload/${mediaId}/finalize`, { method: "POST", headers: bearer(token) }, "safe", what);
  type Processing = { state?: string; check_after_secs?: number; error?: { message?: string } };
  let processing = (fin.json as { data?: { processing_info?: Processing } } | null)?.data?.processing_info;

  // Images finalize at once. Video and GIF are transcoded first.
  const deadline = Date.now() + 10 * 60_000;
  while (processing && processing.state !== "succeeded") {
    if (processing.state === "failed") {
      throw new PublishError("validation", `X could not process ${source.filename}: ${processing.error?.message ?? "no reason given"}`);
    }
    if (Date.now() > deadline) throw new PublishError("transient", `X is still processing ${source.filename} after 10 minutes`);
    await sleep(Math.min(Math.max(processing.check_after_secs ?? 5, 1), 30) * 1000);
    const st = await call(
      fetchImpl,
      `${API}/2/media/upload?command=STATUS&media_id=${encodeURIComponent(mediaId)}`,
      { headers: bearer(token) },
      "safe",
      what,
    );
    processing = (st.json as { data?: { processing_info?: Processing } } | null)?.data?.processing_info;
  }
  return mediaId;
}

// ---------------------------------------------------------------------------
// create post: the one call that cannot be undone
// ---------------------------------------------------------------------------

export async function xCreatePost(
  token: string,
  post: { text: string; mediaIds: string[] },
  fetchImpl: FetchLike = fetch,
  timeoutMs = 30_000,
): Promise<{ id: string }> {
  const body: Record<string, unknown> = { text: post.text };
  if (post.mediaIds.length > 0) body.media = { media_ids: post.mediaIds };
  const res = await call(
    fetchImpl,
    `${API}/2/tweets`,
    { method: "POST", headers: { ...bearer(token), "Content-Type": "application/json" }, body: JSON.stringify(body), timeoutMs },
    "publish",
    "creating the post",
  );
  const id = (res.json as { data?: { id?: string } } | null)?.data?.id;
  // A 2xx with no id means X accepted something and did not say what.
  if (!id) throw new PublishError("unknown_outcome", "X answered the create call without a post id");
  return { id };
}

export const xPostUrl = (username: string, id: string) => `https://x.com/${username}/status/${id}`;
