import { describe, expect, it } from "vitest";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { presentPost, registerTools, TOOLS } from "@/lib/mcp/tools";
import type { AgentContext } from "@/lib/mcp/context";
import type { PostWithRelations, SocialAccountRow } from "@/lib/types";
import { fakeSupabase } from "../helpers/fake-supabase";

const IG = "11111111-1111-4111-8111-111111111111";
const X = "22222222-2222-4222-8222-222222222222";
const MEDIA = "33333333-3333-4333-8333-333333333333";
const POST = "44444444-4444-4444-8444-444444444444";
const SLOT = "55555555-5555-4555-8555-555555555555";

const account = (id: string, platform: "instagram" | "x", username: string): SocialAccountRow => ({
  id,
  user_id: "u1",
  platform,
  platform_user_id: `p-${username}`,
  username,
  display_name: null,
  avatar_url: null,
  status: "active",
  status_reason: null,
  access_expires_at: null,
  last_refreshed_at: null,
  rate_limited_until: null,
  connected_at: "2026-12-01T00:00:00Z",
});

const jpeg = { id: MEDIA, user_id: "u1", storage_path: "u1/a/pic.jpg", filename: "pic.jpg", mime_type: "image/jpeg", kind: "image", size_bytes: 200_000, width: 1080, height: 1080, duration_ms: null, created_at: "2026-12-01T00:00:00Z" };

function setup(extra: Record<string, Record<string, unknown>[]> = {}) {
  const db = fakeSupabase(
    {
      social_accounts: [account(IG, "instagram", "shop_ig"), account(X, "x", "shop_x")] as never,
      media: [jpeg],
      posting_slots: [{ id: SLOT, time_of_day: "09:00:00", weekdays: [1, 2, 3, 4, 5, 6, 7], active: true }],
      post_targets: [],
      usage_events: [],
      ...extra,
    },
    { save_posts: [POST] },
  );
  const ctx: AgentContext = { supabase: db.client, user: { id: "u1", timezone: "Asia/Kolkata" } };
  return { ...db, ctx };
}

/** Speaks MCP over HTTP to the handler, the way an agent does. */
function server(ctx: AgentContext) {
  const mcp = createMcpHandler((s) => registerTools(s, async (auth) => {
    if (auth?.extra?.userId !== "u1") throw new Error("wrong user");
    return ctx;
  }), { serverInfo: { name: "scheduler", version: "test" } });
  const authed = withMcpAuth(mcp, async (_req, token) => (token === "good-token" ? { token, clientId: "agent", scopes: [], extra: { userId: "u1" } } : undefined), {
    required: true,
    resourceMetadataPath: "/.well-known/oauth-protected-resource/mcp",
  });
  let id = 0;
  const send = async (method: string, params: unknown, token: string | null = "good-token") => {
    const res = await authed(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      }),
    );
    const body = await res.text();
    const line = body.split("\n").find((l) => l.startsWith("data: "));
    return { res, json: JSON.parse(line ? line.slice(6) : body) };
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { json } = await send("tools/call", { name, arguments: args });
    const text = json.result?.content?.[0]?.text as string;
    return { isError: Boolean(json.result?.isError), text, data: json.result?.isError ? null : JSON.parse(text), raw: json };
  };
  return { send, call };
}

describe("MCP server", () => {
  it("answers 401 with a pointer to the OAuth metadata when there is no token, or a bad one", async () => {
    const { send } = server(setup().ctx);
    for (const token of [null, "stolen"]) {
      const { res } = await send("tools/list", {}, token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain('resource_metadata="https://app.example/.well-known/oauth-protected-resource/mcp"');
    }
  });

  it("initializes and lists every tool with a schema and hints", async () => {
    const { send } = server(setup().ctx);
    const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.json.result.serverInfo.name).toBe("scheduler");
    const { json } = await send("tools/list", {});
    const names = json.result.tools.map((t: { name: string }) => t.name);
    expect(names.sort()).toEqual(TOOLS.map((t) => t.name).sort());
    expect(new Set(names).size).toBe(names.length);
    for (const t of json.result.tools) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
    }
    const byName = Object.fromEntries(json.result.tools.map((t: { name: string }) => [t.name, t]));
    expect(byName.list_posts.annotations.readOnlyHint).toBe(true);
    expect(byName.delete_posts.annotations.destructiveHint).toBe(true);
    expect(byName.create_post.inputSchema.required).toEqual(expect.arrayContaining(["caption", "account_ids", "schedule"]));
  });

  it("lists accounts without leaking token fields", async () => {
    const { call } = server(setup().ctx);
    const { data, text } = await call("list_accounts");
    expect(data.accounts.map((a: { username: string }) => a.username)).toEqual(["shop_ig", "shop_x"]);
    expect(text).not.toMatch(/token|platform_user_id/);
  });

  it("gives an overview with the user's timezone and the platform rules", async () => {
    const { call } = server(setup({ post_targets: [{ status: "scheduled" }, { status: "scheduled" }, { status: "failed" }] }).ctx);
    const { data } = await call("get_overview");
    expect(data.timezone).toBe("Asia/Kolkata");
    expect(data.post_targets_by_status).toEqual({ scheduled: 2, failed: 1 });
    expect(data.posting_slots).toEqual([{ id: SLOT, time: "09:00", weekdays: [1, 2, 3, 4, 5, 6, 7], active: true }]);
    expect(data.rules.x.text_max_weighted_chars).toBe(280);
    expect(data.rules.instagram.caption_max_chars).toBe(2200);
  });

  it("schedules a post, reading a bare time in the user's timezone", async () => {
    const { ctx, rpcCalls } = setup();
    const { call } = server(ctx);
    const { data } = await call("create_post", {
      caption: "New drop is live",
      account_ids: [IG, X],
      caption_overrides: [{ account_id: X, caption: "New drop" }],
      media_ids: [MEDIA],
      schedule: "at",
      when: "2031-03-04 09:30",
    });
    expect(data).toMatchObject({ post_id: POST, status: "scheduled", scheduled_at_utc: "2031-03-04T04:00:00.000Z", scheduled_at_local: "2031-03-04 09:30" });
    expect(rpcCalls).toHaveLength(1);
    const [item] = (rpcCalls[0].args as { payload: { caption: string; media_ids: string[]; targets: Record<string, unknown>[] }[] }).payload;
    expect(item.caption).toBe("New drop is live");
    expect(item.media_ids).toEqual([MEDIA]);
    expect(item.targets).toEqual([
      { account_id: IG, caption_override: null, status: "scheduled", scheduled_at: "2031-03-04T04:00:00.000Z", timezone: "Asia/Kolkata" },
      { account_id: X, caption_override: "New drop", status: "scheduled", scheduled_at: "2031-03-04T04:00:00.000Z", timezone: "Asia/Kolkata" },
    ]);
  });

  it("honours an explicit offset", async () => {
    const { ctx } = setup();
    const { data } = await server(ctx).call("create_post", { caption: "hi", account_ids: [X], schedule: "at", when: "2031-03-04T09:30:00-05:00" });
    expect(data.scheduled_at_utc).toBe("2031-03-04T14:30:00.000Z");
  });

  it("saves a draft with no accounts and no time", async () => {
    const { ctx, rpcCalls } = setup();
    const { data } = await server(ctx).call("create_post", { caption: "idea", account_ids: [], schedule: "draft" });
    expect(data).toMatchObject({ status: "draft", scheduled_at_utc: null });
    expect(rpcCalls).toHaveLength(1);
  });

  it("refuses bad posts with a reason and saves nothing", async () => {
    const { ctx, rpcCalls } = setup();
    const { call } = server(ctx);
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ caption: "x".repeat(300), account_ids: [X], schedule: "at", when: "2031-03-04 09:30" }, /@shop_x/],
      [{ caption: "no picture", account_ids: [IG], schedule: "at", when: "2031-03-04 09:30" }, /@shop_ig/],
      [{ caption: "hi", account_ids: [X], schedule: "at" }, /needs `when`/],
      [{ caption: "hi", account_ids: [X], schedule: "at", when: "tomorrow morning" }, /not a time/],
      [{ caption: "hi", account_ids: [X], schedule: "at", when: "2020-01-01 09:00" }, /in the past/],
      [{ caption: "hi", account_ids: [], schedule: "at", when: "2031-03-04 09:30" }, /at least one account/],
      [{ caption: "hi", account_ids: ["99999999-9999-4999-8999-999999999999"], schedule: "draft" }, /no longer connected/],
      [{ caption: "hi", account_ids: [X], caption_overrides: [{ account_id: IG, caption: "other" }], schedule: "draft" }, /not in account_ids/],
    ];
    for (const [args, reason] of cases) {
      const result = await call("create_post", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text).toMatch(reason);
    }
    expect(rpcCalls).toHaveLength(0);
  });

  it("lists posting slots with their ids", async () => {
    const { data } = await server(setup().ctx).call("list_posting_slots");
    expect(data).toEqual({ timezone: "Asia/Kolkata", slots: [{ id: SLOT, time: "09:00", weekdays: [1, 2, 3, 4, 5, 6, 7], active: true }] });
  });

  it("adds a posting slot for the signed-in user, every day unless told otherwise", async () => {
    const { ctx, calls } = setup();
    const { call } = server(ctx);
    expect((await call("add_posting_slot", { time: "6:30 PM" })).isError).toBe(false);
    expect((await call("add_posting_slot", { time: "09:00", weekdays: [5, 1, 1, 3] })).isError).toBe(false);
    const inserts = calls.filter((c) => c.table === "posting_slots" && c.method === "insert").map((c) => c.args[0]);
    expect(inserts).toEqual([
      { user_id: "u1", time_of_day: "18:30:00", weekdays: [1, 2, 3, 4, 5, 6, 7] },
      { user_id: "u1", time_of_day: "09:00:00", weekdays: [1, 3, 5] },
    ]);
  });

  it("refuses a slot time or weekday that makes no sense and writes nothing", async () => {
    const { ctx, calls } = setup();
    const { call } = server(ctx);
    const bad = await call("add_posting_slot", { time: "25:00" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/09:00/);
    const days = await call("add_posting_slot", { time: "09:00", weekdays: [0, 8] });
    expect(days.raw.error ?? days.raw.result?.isError).toBeTruthy();
    const empty = await call("update_posting_slot", { slot_id: SLOT });
    expect(empty.text).toMatch(/at least one/);
    expect(calls.filter((c) => ["insert", "update", "delete"].includes(c.method))).toHaveLength(0);
  });

  it("changes and removes a posting slot by id", async () => {
    const { ctx, calls } = setup();
    const { call } = server(ctx);
    const changed = await call("update_posting_slot", { slot_id: SLOT, time: "7am", active: false });
    expect(changed.isError).toBe(false);
    expect(calls.find((c) => c.method === "update")?.args[0]).toEqual({ time_of_day: "07:00:00", active: false });
    const removed = await call("remove_posting_slot", { slot_id: SLOT });
    expect(removed.data).toEqual({ removed: SLOT });
    const filters = calls.filter((c) => c.table === "posting_slots" && c.method === "eq").map((c) => c.args);
    expect(filters).toEqual([["id", SLOT], ["id", SLOT]]);
  });

  it("says so when the slot to change or remove does not exist", async () => {
    const { call } = server(setup({ posting_slots: [] }).ctx);
    for (const [name, args] of [["update_posting_slot", { slot_id: SLOT, active: true }], ["remove_posting_slot", { slot_id: SLOT }]] as const) {
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/does not exist/);
    }
  });

  it("hands out an upload URL in the user's folder and points at the Media page", async () => {
    process.env.APP_URL = "https://app.example/";
    const signed: string[] = [];
    const { ctx } = setup();
    const withStorage: AgentContext = {
      ...ctx,
      supabase: {
        storage: { from: () => ({ createSignedUploadUrl: async (p: string) => (signed.push(p), { data: { signedUrl: `https://storage.example/${p}?token=t`, token: "t", path: p }, error: null }) }) },
      } as never,
    };
    const { data } = await server(withStorage).call("create_upload_url", { filename: "../../My Photo.JPG" });
    expect(signed).toHaveLength(1);
    expect(signed[0]).toMatch(/^u1\/[0-9a-f-]{36}\/My_Photo\.JPG$/);
    expect(data.upload_id).toBe(signed[0].slice(3));
    expect(data.upload_url).toContain(signed[0]);
    expect(data).toMatchObject({ method: "PUT", expires_in_minutes: 120, max_mb: 50, media_page_url: "https://app.example/media" });
  });

  it("rejects arguments that do not fit the schema", async () => {
    const { ctx, rpcCalls } = setup();
    const { raw } = await server(ctx).call("create_post", { caption: "hi", account_ids: ["not-a-uuid"], schedule: "sometime" });
    expect(raw.error ?? raw.result?.isError).toBeTruthy();
    expect(rpcCalls).toHaveLength(0);
  });

  it("hides internal errors from the agent", async () => {
    const broken: AgentContext = {
      user: { id: "u1", timezone: "UTC" },
      supabase: { from: () => { throw new Error("connection string postgres://secret"); } } as never,
    };
    const result = await server(broken).call("list_accounts");
    expect(result.isError).toBe(true);
    expect(result.text).not.toMatch(/secret/);
  });
});

describe("presentPost", () => {
  it("shows each target with local time, live link and error", () => {
    const post = {
      id: POST,
      user_id: "u1",
      caption: "hello",
      source: "manual",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      post_media: [{ position: 0, media: jpeg }],
      post_targets: [
        { id: "t1", post_id: POST, user_id: "u1", account_id: X, platform: "x", caption_override: null, status: "published", scheduled_at: "2026-12-24T03:30:00Z", timezone: "Asia/Kolkata", attempt_count: 1, next_attempt_at: null, platform_post_id: "1", platform_post_url: "https://x.com/shop_x/status/1", published_at: "2026-12-24T03:30:40Z", error_kind: null, last_error_code: null, last_error_message: null, updated_at: "" },
        { id: "t2", post_id: POST, user_id: "u1", account_id: IG, platform: "instagram", caption_override: "ig text", status: "failed", scheduled_at: "2026-12-24T03:30:00Z", timezone: "Asia/Kolkata", attempt_count: 4, next_attempt_at: null, platform_post_id: null, platform_post_url: null, published_at: null, error_kind: "validation", last_error_code: "2207009", last_error_message: "Aspect ratio not supported", updated_at: "" },
      ],
    } as unknown as PostWithRelations;
    const out = presentPost(post, [account(IG, "instagram", "shop_ig"), account(X, "x", "shop_x")], "Asia/Kolkata");
    expect(out.media).toEqual([{ id: MEDIA, filename: "pic.jpg", kind: "image" }]);
    expect(out.targets[0]).toMatchObject({ account: "shop_x", status: "published", scheduled_at_local: "2026-12-24 09:00", live_url: "https://x.com/shop_x/status/1", error: null });
    expect(out.targets[1]).toMatchObject({ account: "shop_ig", status: "failed", caption_override: "ig text", attempts: 4, error: { kind: "validation", code: "2207009", message: "Aspect ratio not supported" } });
  });
});
