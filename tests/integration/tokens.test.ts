import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decrypt } from "@/lib/crypto";
import { PublishError } from "@/lib/platforms/errors";
import { Worker } from "../../worker/runner";
import { getAccessToken, needsRefresh, refreshDueTokens } from "../../worker/tokens";
import { TEST_KEY, createAccount, createMedia, createPost, createTestDb, createUser, getTarget, hasDb, type TestDb } from "../helpers/db";
import { testDeps } from "../helpers/worker";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * X's token endpoint, as far as refresh goes: each refresh token works once.
 * Using it returns a new pair and kills the old one, and a dead one is refused.
 */
function fakeXAuth(initialRefresh: string, opts: { delayMs?: number } = {}) {
  const state = { current: initialRefresh, n: 1, calls: [] as { refreshToken: string; auth: string }[], fail: null as null | (() => Response) };
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url !== "https://api.x.com/2/oauth2/token") throw new Error(`unexpected request to ${url}`);
    const body = new URLSearchParams(String(init?.body));
    const refreshToken = body.get("refresh_token")!;
    state.calls.push({ refreshToken, auth: (init?.headers as Record<string, string>).Authorization });
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (state.fail) return state.fail();
    if (body.get("grant_type") !== "refresh_token" || refreshToken !== state.current) {
      return json({ error: "invalid_grant", error_description: "Value passed for the token was invalid." }, 400);
    }
    state.n++;
    state.current = `refresh-${state.n}`;
    return json({ token_type: "bearer", expires_in: 7200, access_token: `access-${state.n}`, refresh_token: state.current, scope: "tweet.read tweet.write users.read media.write offline.access" });
  };
  return { state, fetch };
}

describe.skipIf(!hasDb)("token refresh", () => {
  let db: TestDb;
  let user: string;

  const tokens = async (accountId: string) => {
    const row = (await db.pool.query("select * from social_account_tokens where account_id = $1", [accountId])).rows[0];
    return {
      row,
      access: decrypt(row.access_token_enc, accountId, TEST_KEY),
      refresh: row.refresh_token_enc ? decrypt(row.refresh_token_enc, accountId, TEST_KEY) : null,
    };
  };
  const account = async (id: string) => (await db.pool.query("select * from social_accounts where id = $1", [id])).rows[0];

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    await db.pool.query("update post_targets set status = 'failed' where status = 'publishing'");
    await db.pool.query("delete from post_targets");
    await db.pool.query("delete from social_accounts");
    await db.pool.query("delete from notifications");
    user = await createUser(db.pool);
  });

  it("decides when a token is due for refresh", () => {
    const now = Date.now();
    const row = (expiresIn: number | null, age: number, refresh: string | null = "r") => ({
      access_expires_at: expiresIn === null ? null : new Date(now + expiresIn),
      access_issued_at: new Date(now - age),
      refresh_token_enc: refresh,
    });
    // X: inside ten minutes of expiry, or a week old on the keepalive sweep.
    expect(needsRefresh("x", row(60 * MIN, 60 * MIN), "publish", now)).toBe(false);
    expect(needsRefresh("x", row(9 * MIN, 111 * MIN), "publish", now)).toBe(true);
    expect(needsRefresh("x", row(-MIN, 121 * MIN), "publish", now)).toBe(true);
    expect(needsRefresh("x", row(60 * MIN, 8 * DAY), "publish", now)).toBe(false);
    expect(needsRefresh("x", row(60 * MIN, 8 * DAY), "keepalive", now)).toBe(true);
    expect(needsRefresh("x", row(9 * MIN, 111 * MIN, null), "publish", now)).toBe(false);
    // Instagram: at least a day old and inside fifteen days of expiry.
    expect(needsRefresh("instagram", row(40 * DAY, 20 * DAY, null), "publish", now)).toBe(false);
    expect(needsRefresh("instagram", row(14 * DAY, 46 * DAY, null), "publish", now)).toBe(true);
    expect(needsRefresh("instagram", row(14 * DAY, 23 * 60 * MIN, null), "publish", now)).toBe(false);
  });

  it("uses a valid X token as it is, with no network call", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", expiresAt: new Date(Date.now() + 90 * MIN) });
    const deps = testDeps(db.pool);
    expect(await getAccessToken(deps, a)).toBe("access-1");
  });

  it("refreshes an X token close to expiry and stores the rotated pair together", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() + 5 * MIN) });
    const x = fakeXAuth("refresh-1");
    const deps = testDeps(db.pool, { fetch: x.fetch });

    expect(await getAccessToken(deps, a)).toBe("access-2");
    expect(x.state.calls).toEqual([{ refreshToken: "refresh-1", auth: `Basic ${Buffer.from("x-client:x-secret").toString("base64")}` }]);

    const t = await tokens(a.id);
    expect(t.access).toBe("access-2");
    expect(t.refresh).toBe("refresh-2");
    expect(t.row.token_version).toBe(2);
    expect(t.row.access_expires_at.getTime()).toBeGreaterThan(Date.now() + 110 * MIN);
    // Stored encrypted, never in the clear.
    expect(t.row.access_token_enc).toMatch(/^v1\./);
    expect(t.row.access_token_enc).not.toContain("access-2");
    expect(t.row.refresh_token_enc).not.toContain("refresh-2");
    const acc = await account(a.id);
    expect(acc.last_refreshed_at).not.toBeNull();
    expect(acc.access_expires_at.getTime()).toBe(t.row.access_expires_at.getTime());

    // The new token is good for two hours, so the next read does not refresh again.
    expect(await getAccessToken(deps, a)).toBe("access-2");
    expect(x.state.calls.length).toBe(1);
  });

  it("refreshes once when many workers need the same token at the same moment", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() + 2 * MIN) });
    // A slow token endpoint, so the requests overlap. It refuses a refresh token that was already used.
    const x = fakeXAuth("refresh-1", { delayMs: 150 });
    const workers = Array.from({ length: 6 }, () => testDeps(db.pool, { fetch: x.fetch }));

    const got = await Promise.all(workers.map((w) => getAccessToken(w, a)));

    expect(x.state.calls.length).toBe(1);
    expect(new Set(got)).toEqual(new Set(["access-2"]));
    const t = await tokens(a.id);
    expect(t.refresh).toBe("refresh-2");
    expect(t.row.token_version).toBe(2);
    expect((await account(a.id)).status).toBe("active");
  });

  it("marks the account for reconnecting when X refuses the refresh token, and keeps the stored tokens", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "revoked", expiresAt: new Date(Date.now() + 2 * MIN) });
    const x = fakeXAuth("something-else");
    const deps = testDeps(db.pool, { fetch: x.fetch });

    const err = await getAccessToken(deps, a).catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.kind).toBe("auth");

    const acc = await account(a.id);
    expect(acc.status).toBe("needs_reconnect");
    expect(acc.status_reason).toContain("X refused the token request");
    const t = await tokens(a.id);
    expect(t.access).toBe("access-1");
    expect(t.row.token_version).toBe(1);
    const n = (await db.pool.query("select kind from notifications where account_id = $1", [a.id])).rows;
    expect(n).toEqual([{ kind: "account_reconnect" }]);
  });

  it("carries on with the current token when the refresh fails for a passing reason", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() + 5 * MIN) });
    const x = fakeXAuth("refresh-1");
    x.state.fail = () => json({ title: "Service Unavailable" }, 503);
    const deps = testDeps(db.pool, { fetch: x.fetch });

    expect(await getAccessToken(deps, a)).toBe("access-1");
    expect((await account(a.id)).status).toBe("active");
    expect((await tokens(a.id)).refresh).toBe("refresh-1");
  });

  it("reports a temporary error when the refresh fails and the token has already expired", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() - MIN) });
    const x = fakeXAuth("refresh-1");
    x.state.fail = () => json({ title: "Service Unavailable" }, 503);
    const err = await getAccessToken(testDeps(db.pool, { fetch: x.fetch }), a).catch((e) => e);
    expect(err.kind).toBe("transient");
    expect((await account(a.id)).status).toBe("active");
  });

  it("does not blame the account when the app's own X credentials are wrong", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() - MIN) });
    const x = fakeXAuth("refresh-1");
    x.state.fail = () => json({ error: "invalid_client", error_description: "Invalid client" }, 401);
    const err = await getAccessToken(testDeps(db.pool, { fetch: x.fetch }), a).catch((e) => e);
    expect(err.kind).toBe("validation");
    expect(err.message).toContain("X_CLIENT_ID");
    expect((await account(a.id)).status).toBe("active");
  });

  it("still saves the rotated tokens when the first write fails after X has replaced them", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() + 2 * MIN) });
    const x = fakeXAuth("refresh-1");
    // The connection drops on the save inside the transaction.
    let dropped = 0;
    const flaky = {
      query: db.pool.query.bind(db.pool),
      connect: async () => {
        const client = await db.pool.connect();
        const real = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        return new Proxy(client, {
          get(target, prop) {
            if (prop === "query") {
              return (...args: unknown[]) => {
                if (typeof args[0] === "string" && args[0].includes("update social_account_tokens") && dropped === 0) {
                  dropped++;
                  return Promise.reject(new Error("connection terminated unexpectedly"));
                }
                return real(...args);
              };
            }
            const value = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as TestDb["pool"];
    const deps = testDeps(flaky, { fetch: x.fetch });

    expect(await getAccessToken(deps, a)).toBe("access-2");
    expect(dropped).toBe(1);
    const t = await tokens(a.id);
    // Without the retry the database would still hold refresh-1, which X has already killed.
    expect(t.access).toBe("access-2");
    expect(t.refresh).toBe("refresh-2");
    expect(x.state.calls.length).toBe(1);
  });

  it("refreshes an expiring Instagram token in its last fifteen days", async () => {
    const a = await createAccount(db.pool, user, "instagram", {
      accessToken: "ig-old",
      refreshToken: null,
      expiresAt: new Date(Date.now() + 10 * DAY),
      issuedAt: new Date(Date.now() - 50 * DAY),
    });
    const calls: string[] = [];
    const deps = testDeps(db.pool, {
      fetch: async (url) => {
        calls.push(url);
        return json({ access_token: "ig-new", token_type: "bearer", expires_in: 5184000 });
      },
    });

    expect(await getAccessToken(deps, a)).toBe("ig-new");
    expect(calls.length).toBe(1);
    const u = new URL(calls[0]);
    expect(u.origin + u.pathname).toBe("https://graph.facebook.com/v27.0/oauth/access_token");
    expect(u.searchParams.get("grant_type")).toBe("fb_exchange_token");
    expect(u.searchParams.get("fb_exchange_token")).toBe("ig-old");
    expect(u.searchParams.get("set_token_expires_in_60_days")).toBe("true");
    expect(u.searchParams.get("client_id")).toBe("ig-app");

    const t = await tokens(a.id);
    expect(t.access).toBe("ig-new");
    expect(t.refresh).toBeNull();
    expect(t.row.access_expires_at.getTime()).toBeGreaterThan(Date.now() + 59 * DAY);
    // Fresh again, so no second call.
    expect(await getAccessToken(deps, a)).toBe("ig-new");
    expect(calls.length).toBe(1);
  });

  it("leaves an Instagram token alone when it is under a day old or far from expiry", async () => {
    const young = await createAccount(db.pool, user, "instagram", { accessToken: "ig-young", refreshToken: null, expiresAt: new Date(Date.now() + 59 * DAY), issuedAt: new Date(Date.now() - 60 * MIN) });
    const mid = await createAccount(db.pool, user, "instagram", { accessToken: "ig-mid", refreshToken: null, expiresAt: new Date(Date.now() + 30 * DAY), issuedAt: new Date(Date.now() - 30 * DAY) });
    const deps = testDeps(db.pool);
    expect(await getAccessToken(deps, young)).toBe("ig-young");
    expect(await getAccessToken(deps, mid)).toBe("ig-mid");
  });

  it("never renews an Instagram token that does not expire", async () => {
    const a = await createAccount(db.pool, user, "instagram", { accessToken: "ig-forever", refreshToken: null, expiresAt: null, issuedAt: new Date(Date.now() - 400 * DAY) });
    const calls: string[] = [];
    const deps = testDeps(db.pool, {
      fetch: async (url) => {
        calls.push(url);
        return json({ access_token: "should-not-happen" });
      },
    });
    expect(await getAccessToken(deps, a)).toBe("ig-forever");
    expect(await refreshDueTokens(deps)).toEqual({ refreshed: 0, failed: 0 });
    expect(calls.length).toBe(0);
    expect((await account(a.id)).status).toBe("active");
  });

  it("marks an Instagram account for reconnecting once its token has expired", async () => {
    const a = await createAccount(db.pool, user, "instagram", { accessToken: "ig-dead", refreshToken: null, expiresAt: new Date(Date.now() - DAY), issuedAt: new Date(Date.now() - 61 * DAY) });
    const err = await getAccessToken(testDeps(db.pool), a).catch((e) => e);
    expect(err.kind).toBe("auth");
    expect((await account(a.id)).status).toBe("needs_reconnect");
  });

  it("marks the account when the stored token cannot be decrypted", async () => {
    const a = await createAccount(db.pool, user, "x", { expiresAt: new Date(Date.now() + 90 * MIN) });
    const deps = testDeps(db.pool, { key: Buffer.alloc(32, 7) });
    const media = await createMedia(db.pool, user);
    const { targetIds } = await createPost(db.pool, user, [a], { mediaIds: [media] });
    await new Worker(deps).runOnce();
    const t = await getTarget(db.pool, targetIds[0]);
    expect(t.status).toBe("failed");
    expect(t.error_kind).toBe("auth");
    expect(t.last_error_code).toBe("token_unreadable");
    expect(deps.x.publishCalls).toBe(0);
    expect((await account(a.id)).status).toBe("needs_reconnect");
  });

  it("refreshes before publishing and hands the publisher the new token", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() + MIN) });
    const { targetIds } = await createPost(db.pool, user, [a]);
    const x = fakeXAuth("refresh-1");
    const deps = testDeps(db.pool, { fetch: x.fetch });
    let seen = "";
    deps.x.onPublish = async (job, ctx) => {
      seen = ctx.token;
      await ctx.beforePublishCall();
      return deps.x.land(job);
    };
    await new Worker(deps).runOnce();
    expect(seen).toBe("access-2");
    expect((await getTarget(db.pool, targetIds[0])).status).toBe("published");
    // No token, old or new, reached the log.
    const log = deps.captured.logs.join("\n");
    for (const secret of ["access-1", "access-2", "refresh-1", "refresh-2"]) expect(log).not.toContain(secret);
  });

  it("sweeps tokens that are due even when no post is waiting", async () => {
    const stale = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() - 6 * DAY), issuedAt: new Date(Date.now() - 8 * DAY) });
    const fresh = await createAccount(db.pool, user, "x", { accessToken: "keep", refreshToken: "keep-r", expiresAt: new Date(Date.now() + 90 * MIN), issuedAt: new Date(Date.now() - 30 * MIN) });
    const x = fakeXAuth("refresh-1");
    const deps = testDeps(db.pool, { fetch: x.fetch });

    expect(await refreshDueTokens(deps)).toEqual({ refreshed: 1, failed: 0 });
    expect((await tokens(stale.id)).refresh).toBe("refresh-2");
    expect((await tokens(fresh.id)).access).toBe("keep");
    // Nothing is due on the second sweep.
    expect(await refreshDueTokens(deps)).toEqual({ refreshed: 0, failed: 0 });
    expect(x.state.calls.length).toBe(1);
  });

  it("emails the owner when the sweep finds a dead login", async () => {
    const a = await createAccount(db.pool, user, "x", { accessToken: "access-1", refreshToken: "revoked", expiresAt: new Date(Date.now() - 6 * DAY), issuedAt: new Date(Date.now() - 8 * DAY) });
    const x = fakeXAuth("other");
    const deps = testDeps(db.pool, { fetch: x.fetch });
    expect(await refreshDueTokens(deps)).toEqual({ refreshed: 0, failed: 1 });
    await new Worker(deps).runOnce();
    expect(deps.captured.emails.map((e) => e.subject)).toEqual([`Reconnect X (@${a.username})`]);
    // Already marked, so the next sweep leaves it alone and sends nothing more.
    expect(await refreshDueTokens(deps)).toEqual({ refreshed: 0, failed: 0 });
    await new Worker(deps).runOnce();
    expect(deps.captured.emails.length).toBe(1);
  });
});
