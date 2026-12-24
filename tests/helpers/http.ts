import type { Job, PublishContext } from "../../worker/types";

export type Call = { method: string; url: string; path: string; query: URLSearchParams; headers: Record<string, string>; body: unknown; raw: BodyInit | null | undefined };
type Handler = (call: Call) => Response | Promise<Response> | undefined | void;

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** A fake HTTP server. Routes are tried in order: "METHOD /path" or a regex against "METHOD /path". */
export function fakeHttp(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    const raw = init?.body;
    if (typeof raw === "string") {
      const type = String((init?.headers as Record<string, string> | undefined)?.["Content-Type"] ?? "");
      body = type.includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    } else if (raw instanceof FormData) {
      body = Object.fromEntries([...raw.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `<${(v as Blob).size} bytes>`]));
    }
    const call: Call = { method, url: input, path: u.pathname, query: u.searchParams, headers: (init?.headers as Record<string, string>) ?? {}, body, raw };
    calls.push(call);
    for (const [pattern, handler] of Object.entries(routes)) {
      const key = `${method} ${u.pathname}`;
      const match = pattern.startsWith("re:") ? new RegExp(pattern.slice(3)).test(key) : pattern === key;
      if (!match) continue;
      const res = await handler(call);
      if (res) return res;
    }
    throw new Error(`no fake route for ${method} ${u.pathname}`);
  };
  return { fetch, calls, paths: () => calls.map((c) => `${c.method} ${c.path}`) };
}

export function testJob(overrides: Partial<Job> = {}): Job {
  return {
    targetId: "target-1",
    postId: "post-1",
    userId: "user-1",
    platform: "x",
    claim: "worker:claim",
    scheduledAt: new Date(),
    timezone: "UTC",
    failures: 0,
    caption: "hello world",
    media: [],
    account: { id: "account-1", userId: "user-1", platform: "x", platformUserId: "1001", username: "handle", status: "active" },
    containerId: null,
    containerFingerprint: null,
    user: { email: "owner@example.com", alertEmail: null, emailAlerts: true, timezone: "UTC" },
    ...overrides,
  };
}

/** A publish context that records what the publisher did, in order. */
export function testContext(fetch: PublishContext["fetch"], overrides: Partial<PublishContext> = {}) {
  const events: string[] = [];
  const sleeps: number[] = [];
  const ctx: PublishContext = {
    token: "secret-access-token",
    fetch: async (url, init) => {
      const u = new URL(url);
      events.push(`${(init?.method ?? "GET").toUpperCase()} ${u.pathname}`);
      return fetch(url, init);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    media: {
      signedUrl: async (path) => `https://storage.test/${path}?token=signed`,
      readRange: async (_path, start, end) => {
        events.push(`read ${start}-${end}`);
        return new Uint8Array(end - start);
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    beforePublishCall: async (opts) => {
      events.push(opts?.dailyLimit ? `marker dailyLimit=${opts.dailyLimit}` : "marker");
    },
    recordUsage: async (kind) => {
      events.push(`usage ${kind}`);
    },
    saveContainer: async (id, fingerprint) => {
      events.push(`save ${id} ${fingerprint.length}`);
    },
    ...overrides,
  };
  return { ctx, events, sleeps };
}
