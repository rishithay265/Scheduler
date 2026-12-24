import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { Email } from "@/lib/email";
import { PublishError } from "@/lib/platforms/errors";
import { DEFAULT_SETTINGS, type Deps, type Job, type Logger, type PublishContext, type PublishResult, type Publisher, type Reconciled } from "../../worker/types";
import { TEST_KEY } from "./db";

export type Captured = { emails: Email[]; logs: string[] };

/** A scriptable stand-in for a real platform. It records every post that "went live". */
export function fakePlatform() {
  const posts: { id: string; targetId: string; text: string }[] = [];
  const platform = {
    posts,
    publishCalls: 0,
    reconcileCalls: 0,
    /** Replace to script a failure. The default publishes. */
    onPublish: null as null | ((job: Job, ctx: PublishContext) => Promise<PublishResult>),
    onReconcile: null as null | ((job: Job) => Promise<Reconciled>),
    /** What the platform does when the publish call lands. */
    land(job: Job): PublishResult {
      const id = `post_${posts.length + 1}`;
      posts.push({ id, targetId: job.targetId, text: job.caption });
      return { postId: id, url: `https://platform.test/${id}` };
    },
    countFor: (targetId: string) => posts.filter((p) => p.targetId === targetId).length,
    publisher: null as unknown as Publisher,
  };
  platform.publisher = {
    async publish(job, ctx) {
      platform.publishCalls++;
      if (platform.onPublish) return platform.onPublish(job, ctx);
      await ctx.beforePublishCall();
      return platform.land(job);
    },
    async reconcile(job) {
      platform.reconcileCalls++;
      if (platform.onReconcile) return platform.onReconcile(job);
      const hit = posts.find((p) => p.targetId === job.targetId);
      return hit ? { state: "published", postId: hit.id, url: `https://platform.test/${hit.id}` } : { state: "not_published" };
    },
  };
  return platform;
}

export type FakePlatform = ReturnType<typeof fakePlatform>;

/** Ready-made failures to script onto a fake platform. */
export const script = {
  /** The platform refuses the post. */
  rejected(p: FakePlatform) {
    p.onPublish = async () => {
      throw new PublishError("validation", "The platform rejected this post", { code: "rejected" });
    };
  },
  /** A temporary error every time. */
  down(p: FakePlatform) {
    p.onPublish = async () => {
      throw new PublishError("transient", "The platform is down", { code: 503 });
    };
  },
  /** A temporary error on the first `times` tries, then success. */
  flaky(p: FakePlatform, times: number) {
    p.onPublish = async (job, ctx) => {
      if (job.failures < times) throw new PublishError("transient", "The platform had a temporary error", { code: 503 });
      await ctx.beforePublishCall();
      return p.land(job);
    };
  },
  /** The post goes out and the answer is lost. */
  landsWithoutAnswer(p: FakePlatform) {
    p.onPublish = async (job, ctx) => {
      await ctx.beforePublishCall();
      p.land(job);
      throw new PublishError("unknown_outcome", "No response within 30s while creating the post", { code: "timeout" });
    };
  },
  /** The answer is lost and the platform cannot be checked afterwards. */
  lost(p: FakePlatform) {
    p.onPublish = async (_job, ctx) => {
      await ctx.beforePublishCall();
      throw new PublishError("unknown_outcome", "No response within 30s while creating the post", { code: "timeout" });
    };
    p.onReconcile = async () => ({ state: "unknown", reason: "The platform could not be checked" });
  },
};

/**
 * Worker dependencies for a test. Pass `platforms` to make several workers
 * talk to the same fake platform.
 */
export function testDeps(
  pool: pg.Pool,
  overrides: Partial<Deps> = {},
  platforms: { x?: FakePlatform; instagram?: FakePlatform } = {},
): Deps & { captured: Captured; x: FakePlatform; instagram: FakePlatform } {
  const captured: Captured = { emails: [], logs: [] };
  const log: Logger = {
    info: (m, f) => captured.logs.push(`info ${m} ${JSON.stringify(f ?? {})}`),
    warn: (m, f) => captured.logs.push(`warn ${m} ${JSON.stringify(f ?? {})}`),
    error: (m, f) => captured.logs.push(`error ${m} ${JSON.stringify(f ?? {})}`),
  };
  const x = platforms.x ?? fakePlatform();
  const instagram = platforms.instagram ?? fakePlatform();
  return {
    pool,
    key: TEST_KEY,
    workerId: `test-${randomBytes(3).toString("hex")}`,
    fetch: async () => {
      throw new Error("no network in tests");
    },
    sleep: async () => {},
    log,
    media: {
      signedUrl: async (p) => `https://storage.test/${p}?token=signed`,
      readRange: async (_p, start, end) => new Uint8Array(end - start),
    },
    publishers: { x: x.publisher, instagram: instagram.publisher },
    apps: { x: { clientId: "x-client", clientSecret: "x-secret" }, instagram: { appId: "ig-app", appSecret: "ig-secret" } },
    sendEmail: async (email) => {
      captured.emails.push(email);
    },
    appUrl: "https://app.test",
    settings: { ...DEFAULT_SETTINGS },
    ...overrides,
    captured,
    x,
    instagram,
  };
}

/**
 * A pool that can be "unplugged". After kill(), every query fails, which is
 * what a worker looks like from the database's side when its process dies:
 * no more heartbeats, no outcome written.
 */
export function killablePool(pool: pg.Pool): { pool: pg.Pool; kill: () => void } {
  let dead = false;
  const gone = () => Promise.reject(new Error("connection lost"));
  const wrapped = {
    query: (...args: unknown[]) => (dead ? gone() : (pool.query as (...a: unknown[]) => unknown)(...args)),
    connect: () => (dead ? gone() : pool.connect()),
  } as unknown as pg.Pool;
  return { pool: wrapped, kill: () => (dead = true) };
}

/** A promise the test resolves by hand, to hold a publisher mid-call. */
export function gate<T = void>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (open = resolve));
  return { promise, open };
}

export async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Moves time forward for the worker by pulling retry and lease times into the past. */
export async function elapse(pool: pg.Pool): Promise<void> {
  await pool.query("update post_targets set next_attempt_at = now() - interval '1 second' where status = 'scheduled' and next_attempt_at is not null");
  await pool.query("update post_targets set lease_expires_at = now() - interval '1 second' where status = 'publishing'");
  await pool.query("update social_accounts set rate_limited_until = null where rate_limited_until is not null");
}
