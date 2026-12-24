import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PublishError } from "@/lib/platforms/errors";
import { claimDue } from "../../worker/claim";
import { deliverNotifications } from "../../worker/alerts";
import { Worker } from "../../worker/runner";
import { createAccount, createMedia, createPost, createTestDb, createUser, getAttempts, getTarget, hasDb, type TestAccount, type TestDb } from "../helpers/db";
import { elapse, fakePlatform, gate, killablePool, script, testDeps, until } from "../helpers/worker";

const notifications = async (db: TestDb, userId: string) =>
  (await db.pool.query("select kind, status, subject, body, target_id from notifications where user_id = $1 order by created_at", [userId])).rows;

describe.skipIf(!hasDb)("worker", () => {
  let db: TestDb;
  let user: string;
  let realX: TestAccount;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db?.close();
  });

  // A fresh user per test keeps usage counts and notifications apart.
  beforeEach(async () => {
    // The schema refuses to delete a post that is mid-publish, so release those first.
    await db.pool.query("update post_targets set status = 'failed' where status = 'publishing'");
    await db.pool.query("delete from post_targets");
    await db.pool.query("delete from notifications");
    user = await createUser(db.pool, { timezone: "America/New_York" });
    realX = await createAccount(db.pool, user, "x");
  });

  describe("claiming", () => {
    it("gives each due post to exactly one of several workers claiming at once", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 40; i++) ids.push((await createPost(db.pool, user, [realX], { caption: `post ${i}` })).targetIds[0]);

      const workers = Array.from({ length: 8 }, () => testDeps(db.pool));
      // Every worker asks for more than its share, all at the same moment.
      const results = await Promise.all(workers.map((w) => claimDue(w, 15)));

      const claimed = results.flat().map((c) => c.targetId);
      expect(claimed.length).toBe(40);
      expect(new Set(claimed).size).toBe(40);
      expect(new Set(claimed)).toEqual(new Set(ids));
      // Each claim token names the worker that took it, and no two are alike.
      expect(new Set(results.flat().map((c) => c.claim)).size).toBe(40);
    });

    it("lets one worker win when twenty race for a single post", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const results = await Promise.all(Array.from({ length: 20 }, () => claimDue(testDeps(db.pool), 1)));
      expect(results.flat().length).toBe(1);
      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("publishing");
      expect(t.claimed_by).toBe(results.flat()[0].claim);
      expect(t.lease_expires_at.getTime()).toBeGreaterThan(Date.now() + 60_000);
    });

    it("leaves alone posts that are not due, are drafts, are waiting on a retry, or whose account is rate limited", async () => {
      const future = await createPost(db.pool, user, [realX], { scheduledAt: new Date(Date.now() + 60_000) });
      const draft = await createPost(db.pool, user, [realX], { status: "draft" });
      const waiting = await createPost(db.pool, user, [realX]);
      await db.pool.query("update post_targets set next_attempt_at = now() + interval '5 minutes' where id = $1", [waiting.targetIds[0]]);
      const limited = await createAccount(db.pool, user, "x");
      await db.pool.query("update social_accounts set rate_limited_until = now() + interval '10 minutes' where id = $1", [limited.id]);
      const held = await createPost(db.pool, user, [limited]);
      const due = await createPost(db.pool, user, [realX]);

      const claims = await claimDue(testDeps(db.pool), 10);
      expect(claims.map((c) => c.targetId)).toEqual([due.targetIds[0]]);
      for (const id of [future.targetIds[0], waiting.targetIds[0], held.targetIds[0]]) expect((await getTarget(db.pool, id)).status).toBe("scheduled");
      expect((await getTarget(db.pool, draft.targetIds[0])).status).toBe("draft");
    });
  });

  describe("publishing", () => {
    it("publishes a due post once and records the attempt", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "hello world" });
      const deps = testDeps(db.pool);
      const result = await new Worker(deps).runOnce();
      expect(result.claimed).toBe(1);

      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("published");
      expect(t.platform_post_id).toBe("post_1");
      expect(t.platform_post_url).toBe("https://platform.test/post_1");
      expect(t.published_at).not.toBeNull();
      expect(t.claimed_by).toBeNull();
      expect(t.lease_expires_at).toBeNull();
      expect(deps.x.countFor(targetIds[0])).toBe(1);

      const attempts = await getAttempts(db.pool, targetIds[0]);
      expect(attempts.length).toBe(1);
      expect(attempts[0].outcome).toBe("published");
      expect(attempts[0].publish_requested_at).not.toBeNull();
      expect(attempts[0].worker_id).toBe(deps.workerId);

      const usage = await db.pool.query("select kind from usage_events where account_id = $1", [realX.id]);
      expect(usage.rows).toEqual([{ kind: "publish" }]);

      // Nothing left to do on the next pass.
      expect((await new Worker(deps).runOnce()).claimed).toBe(0);
      expect(deps.x.countFor(targetIds[0])).toBe(1);
    });

    it("publishes each of 30 posts exactly once with three workers running together", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 30; i++) ids.push((await createPost(db.pool, user, [realX], { caption: `bulk ${i}` })).targetIds[0]);
      const platform = fakePlatform();
      const workers = [1, 2, 3].map(() => new Worker(testDeps(db.pool, {}, { x: platform })));
      // Several passes each, interleaved, until the queue is empty.
      for (let round = 0; round < 4; round++) await Promise.all(workers.map((w) => w.runOnce()));

      expect(platform.posts.length).toBe(30);
      expect(ids.every((id) => platform.countFor(id) === 1)).toBe(true);
      const statuses = await db.pool.query("select status, count(*)::int as n from post_targets where id = any($1) group by status", [ids]);
      expect(statuses.rows).toEqual([{ status: "published", n: 30 }]);
    });

    it("uses the caption written for the platform when there is one", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "the shared caption" });
      await db.pool.query("update post_targets set caption_override = 'the X caption' where id = $1", [targetIds[0]]);
      const deps = testDeps(db.pool);
      await new Worker(deps).runOnce();
      expect(deps.x.posts).toEqual([{ id: "post_1", targetId: targetIds[0], text: "the X caption" }]);
      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.platform_post_url).toBe("https://platform.test/post_1");
    });

    it("fails a post that breaks a platform rule without calling the platform", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "x".repeat(300) });
      const deps = testDeps(db.pool);
      await new Worker(deps).runOnce();
      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("failed");
      expect(t.error_kind).toBe("validation");
      expect(t.last_error_code).toBe("invalid_post");
      expect(deps.x.publishCalls).toBe(0);
    });

    it("stops a post that is more than a day late instead of publishing it", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { scheduledAt: new Date(Date.now() - 25 * 3600_000) });
      const deps = testDeps(db.pool);
      await new Worker(deps).runOnce();
      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("failed");
      expect(t.last_error_code).toBe("missed_window");
      expect(deps.x.publishCalls).toBe(0);
    });
  });

  describe("retries", () => {
    it("retries a temporary error with growing waits, then publishes once", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "retry me" });
      const id = targetIds[0];
      const deps = testDeps(db.pool);
      script.flaky(deps.x, 2);
      const worker = new Worker(deps);

      await worker.runOnce();
      let t = await getTarget(db.pool, id);
      expect(t.status).toBe("scheduled");
      expect(t.attempt_count).toBe(1);
      expect(t.error_kind).toBe("transient");
      let wait = t.next_attempt_at.getTime() - Date.now();
      expect(wait).toBeGreaterThan(50_000);
      expect(wait).toBeLessThan(70_000);

      // Not due for a retry yet, so another pass does nothing.
      expect((await worker.runOnce()).claimed).toBe(0);

      await elapse(db.pool);
      await worker.runOnce();
      t = await getTarget(db.pool, id);
      expect(t.status).toBe("scheduled");
      expect(t.attempt_count).toBe(2);
      wait = t.next_attempt_at.getTime() - Date.now();
      expect(wait).toBeGreaterThan(4.5 * 60_000);
      expect(wait).toBeLessThan(5.5 * 60_000);

      await elapse(db.pool);
      await worker.runOnce();
      t = await getTarget(db.pool, id);
      expect(t.status).toBe("published");
      expect(t.last_error_message).toBeNull();
      expect(deps.x.countFor(id)).toBe(1);
      expect((await getAttempts(db.pool, id)).map((a) => [a.attempt_no, a.outcome])).toEqual([
        [1, "retry"],
        [2, "retry"],
        [3, "published"],
      ]);
    });

    it("gives up after three retries and emails the owner once", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "never works" });
      const id = targetIds[0];
      const deps = testDeps(db.pool);
      script.down(deps.x);
      const worker = new Worker(deps);

      const waits: number[] = [];
      for (let i = 0; i < 6; i++) {
        await worker.runOnce();
        const t = await getTarget(db.pool, id);
        if (t.next_attempt_at) waits.push(Math.round((t.next_attempt_at.getTime() - Date.now()) / 60_000));
        await elapse(db.pool);
      }

      const t = await getTarget(db.pool, id);
      expect(t.status).toBe("failed");
      expect(t.attempt_count).toBe(4);
      expect(t.error_kind).toBe("transient");
      expect(t.last_error_message).toContain("gave up after 4 tries");
      // The first try plus three retries, waiting 1, 5 and 15 minutes.
      expect(waits).toEqual([1, 5, 15]);
      expect((await getAttempts(db.pool, id)).map((a) => a.outcome)).toEqual(["retry", "retry", "retry", "failed"]);
      expect(deps.x.posts.length).toBe(0);

      const sent = await notifications(db, user);
      expect(sent.map((n) => [n.kind, n.status])).toEqual([["post_failed", "sent"]]);
      expect(deps.captured.emails.length).toBe(1);
      expect(deps.captured.emails[0].subject).toContain("Post failed on X");
      expect(deps.captured.emails[0].text).toContain("The platform is down");
      expect(deps.captured.emails[0].text).toContain("https://app.test/history");
    });

    it("does not retry a rejected post", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "bad post" });
      const deps = testDeps(db.pool);
      script.rejected(deps.x);
      const worker = new Worker(deps);
      await worker.runOnce();
      await elapse(db.pool);
      await worker.runOnce();

      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("failed");
      expect(t.error_kind).toBe("validation");
      expect(t.next_attempt_at).toBeNull();
      expect((await getAttempts(db.pool, targetIds[0])).length).toBe(1);
      expect(deps.captured.emails.length).toBe(1);
    });

    it("does not retry a rejected login, marks the account, and sends one reconnect email for the batch", async () => {
      const posts = [];
      for (let i = 0; i < 3; i++) posts.push((await createPost(db.pool, user, [realX], { caption: `post ${i}` })).targetIds[0]);
      const deps = testDeps(db.pool);
      deps.x.onPublish = async () => {
        throw new PublishError("auth", "X rejected the account's token: Unauthorized", { code: 401 });
      };
      const worker = new Worker(deps);
      await worker.runOnce();
      await elapse(db.pool);
      await worker.runOnce();

      for (const id of posts) {
        const t = await getTarget(db.pool, id);
        expect(t.status).toBe("failed");
        expect(t.error_kind).toBe("auth");
        expect((await getAttempts(db.pool, id)).length).toBe(1);
      }
      const account = (await db.pool.query("select status, status_reason from social_accounts where id = $1", [realX.id])).rows[0];
      expect(account.status).toBe("needs_reconnect");
      expect(account.status_reason).toContain("Unauthorized");

      const sent = await notifications(db, user);
      expect(sent.map((n) => n.kind)).toEqual(["account_reconnect"]);
      expect(deps.captured.emails.length).toBe(1);
      expect(deps.captured.emails[0].subject).toBe(`Reconnect X (@${realX.username})`);
      expect(deps.captured.emails[0].text).toContain("https://app.test/accounts");

      // A later post for the disconnected account fails without reaching the platform.
      const calls = deps.x.publishCalls;
      const late = await createPost(db.pool, user, [realX]);
      await worker.runOnce();
      const t = await getTarget(db.pool, late.targetIds[0]);
      expect(t.status).toBe("failed");
      expect(t.last_error_code).toBe("account_disconnected");
      expect(deps.x.publishCalls).toBe(calls);
    });
  });

  describe("unknown publish results", () => {
    it("checks the platform after a timeout and records the post it finds, without posting again", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "went through" });
      const id = targetIds[0];
      const deps = testDeps(db.pool);
      script.landsWithoutAnswer(deps.x);
      const worker = new Worker(deps);
      await worker.runOnce();

      const t = await getTarget(db.pool, id);
      expect(t.status).toBe("published");
      expect(t.platform_post_id).toBe("post_1");
      expect(t.platform_post_url).toBe("https://platform.test/post_1");
      expect(deps.x.countFor(id)).toBe(1);
      expect(deps.x.reconcileCalls).toBe(1);
      const attempts = await getAttempts(db.pool, id);
      expect(attempts.length).toBe(1);
      expect(attempts[0].outcome).toBe("published");
      expect(attempts[0].detail).toEqual({ reconciled: true });

      await elapse(db.pool);
      await worker.runOnce();
      expect(deps.x.countFor(id)).toBe(1);
      expect(deps.x.publishCalls).toBe(1);
    });

    it("retries after a timeout only when the platform shows the post is not there", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const id = targetIds[0];
      const deps = testDeps(db.pool);
      let first = true;
      deps.x.onPublish = async (job, ctx) => {
        await ctx.beforePublishCall();
        if (first) {
          first = false;
          // The request never reached the platform.
          throw new PublishError("unknown_outcome", "No response within 30s while creating the post");
        }
        return deps.x.land(job);
      };
      const worker = new Worker(deps);
      await worker.runOnce();

      let t = await getTarget(db.pool, id);
      expect(deps.x.reconcileCalls).toBe(1);
      expect(t.status).toBe("scheduled");
      expect(t.attempt_count).toBe(1);
      expect(t.last_error_message).toContain("X was checked and the post is not there");
      expect(deps.x.countFor(id)).toBe(0);

      await elapse(db.pool);
      await worker.runOnce();
      t = await getTarget(db.pool, id);
      expect(t.status).toBe("published");
      expect(deps.x.countFor(id)).toBe(1);
    });

    it("sets needs_review when the platform cannot say, and never retries on its own", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "who knows" });
      const id = targetIds[0];
      const deps = testDeps(db.pool);
      script.lost(deps.x);
      const worker = new Worker(deps);
      await worker.runOnce();

      let t = await getTarget(db.pool, id);
      expect(t.status).toBe("needs_review");
      expect(t.error_kind).toBe("unknown_outcome");
      expect(t.next_attempt_at).toBeNull();
      expect(t.claimed_by).toBeNull();
      expect((await getAttempts(db.pool, id)).map((a) => a.outcome)).toEqual(["needs_review"]);

      for (let i = 0; i < 3; i++) {
        await elapse(db.pool);
        expect((await worker.runOnce()).claimed).toBe(0);
      }
      t = await getTarget(db.pool, id);
      expect(t.status).toBe("needs_review");
      expect((await getAttempts(db.pool, id)).length).toBe(1);
      expect(deps.x.publishCalls).toBe(1);

      const sent = await notifications(db, user);
      expect(sent.map((n) => n.kind)).toEqual(["needs_review"]);
      expect(deps.captured.emails[0].subject).toContain("Check a post on X");
      expect(deps.captured.emails[0].text).toContain("It has not been retried");
    });

    it("sets needs_review when the check itself fails", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const deps = testDeps(db.pool);
      deps.x.onPublish = async (_job, ctx) => {
        await ctx.beforePublishCall();
        throw new PublishError("unknown_outcome", "X had a temporary problem while creating the post: 503");
      };
      deps.x.onReconcile = async () => {
        throw new Error("lookup failed");
      };
      await new Worker(deps).runOnce();
      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("needs_review");
      expect(t.last_error_message).toContain("Could not check X: lookup failed");
    });

    it("treats a temporary error after the publish call as unknown, not as safe to retry", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const deps = testDeps(db.pool);
      deps.x.onPublish = async (job, ctx) => {
        await ctx.beforePublishCall();
        deps.x.land(job);
        // A publisher bug: it calls this "transient" although the post went out.
        throw new PublishError("transient", "socket hang up");
      };
      const worker = new Worker(deps);
      await worker.runOnce();
      await elapse(db.pool);
      await worker.runOnce();
      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("published");
      expect(deps.x.countFor(targetIds[0])).toBe(1);
      expect(deps.x.publishCalls).toBe(1);
    });
  });

  describe("worker restarts", () => {
    it("does not publish twice when a worker dies after the post went out and before recording it", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX], { caption: "exactly once" });
      const id = targetIds[0];

      // Worker one: the publish call lands, then the process dies.
      const line = killablePool(db.pool);
      const one = testDeps(line.pool);
      const hold = gate();
      one.x.onPublish = async (job, ctx) => {
        await ctx.beforePublishCall();
        const result = one.x.land(job);
        await hold.promise;
        return result;
      };
      const dying = new Worker(one);
      await dying.tick();
      await until(() => one.x.posts.length === 1);
      line.kill();
      hold.open();
      await dying.drain();

      let t = await getTarget(db.pool, id);
      expect(t.status).toBe("publishing");
      const open = await getAttempts(db.pool, id);
      expect(open.length).toBe(1);
      expect(open[0].publish_requested_at).not.toBeNull();
      expect(open[0].outcome).toBeNull();

      // Worker two starts. While the first worker's lease is still running it must not touch the post.
      // Both workers talk to the same platform.
      const two = testDeps(db.pool, {}, { x: one.x });
      one.x.onPublish = null;
      const before = one.x.publishCalls;
      const restarted = new Worker(two);
      expect(await restarted.runOnce()).toEqual({ recovered: 0, claimed: 0 });

      await elapse(db.pool);
      expect(await restarted.runOnce()).toEqual({ recovered: 1, claimed: 0 });

      t = await getTarget(db.pool, id);
      expect(t.status).toBe("published");
      expect(t.platform_post_id).toBe("post_1");
      expect(two.x.publishCalls).toBe(before);
      expect(two.x.reconcileCalls).toBe(1);
      expect(two.x.countFor(id)).toBe(1);
      const attempts = await getAttempts(db.pool, id);
      expect(attempts.length).toBe(1);
      expect(attempts[0].outcome).toBe("published");

      await elapse(db.pool);
      expect(await restarted.runOnce()).toEqual({ recovered: 0, claimed: 0 });
      expect(two.x.countFor(id)).toBe(1);
    });

    it("requeues and publishes once when a worker dies before the publish call", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const id = targetIds[0];
      const line = killablePool(db.pool);
      const one = testDeps(line.pool);
      const hold = gate();
      let reached = false;
      one.x.onPublish = async (job, ctx) => {
        reached = true;
        // Still uploading media when the process dies.
        await hold.promise;
        await ctx.beforePublishCall();
        return one.x.land(job);
      };
      const dying = new Worker(one);
      await dying.tick();
      await until(() => reached);
      line.kill();
      hold.open();
      await dying.drain();
      expect(one.x.posts.length).toBe(0);

      const two = testDeps(db.pool);
      const restarted = new Worker(two);
      await elapse(db.pool);
      expect(await restarted.runOnce()).toEqual({ recovered: 1, claimed: 0 });
      let t = await getTarget(db.pool, id);
      expect(t.status).toBe("scheduled");
      // Being interrupted does not use up a retry.
      expect(t.attempt_count).toBe(0);

      expect((await restarted.runOnce()).claimed).toBe(1);
      t = await getTarget(db.pool, id);
      expect(t.status).toBe("published");
      expect(two.x.countFor(id)).toBe(1);
      expect((await getAttempts(db.pool, id)).map((a) => a.outcome)).toEqual(["interrupted", "published"]);
    });

    it("sets needs_review on restart when the platform cannot confirm a publish that was in flight", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const id = targetIds[0];
      const line = killablePool(db.pool);
      const one = testDeps(line.pool);
      const hold = gate();
      let sent = false;
      one.x.onPublish = async (job, ctx) => {
        await ctx.beforePublishCall();
        sent = true;
        await hold.promise;
        return one.x.land(job);
      };
      const dying = new Worker(one);
      await dying.tick();
      await until(() => sent);
      line.kill();
      hold.open();
      await dying.drain();

      const two = testDeps(db.pool);
      two.x.onReconcile = async () => ({ state: "unknown", reason: "X did not answer the lookup" });
      await elapse(db.pool);
      await new Worker(two).runOnce();
      const t = await getTarget(db.pool, id);
      expect(t.status).toBe("needs_review");
      expect(two.x.publishCalls).toBe(0);
      expect(t.last_error_message).toContain("X did not answer the lookup");
    });

    it("refuses to publish when another worker has taken over the claim", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const id = targetIds[0];
      const deps = testDeps(db.pool);
      deps.x.onPublish = async (job, ctx) => {
        // This worker stalled past its lease and another one took the post.
        await db.pool.query("update post_targets set claimed_by = 'other-worker:1' where id = $1", [id]);
        await ctx.beforePublishCall();
        return deps.x.land(job);
      };
      await new Worker(deps).runOnce();

      expect(deps.x.posts.length).toBe(0);
      const t = await getTarget(db.pool, id);
      // The other worker's claim is untouched.
      expect(t.status).toBe("publishing");
      expect(t.claimed_by).toBe("other-worker:1");
      expect((await getAttempts(db.pool, id)).map((a) => a.outcome)).toEqual(["interrupted"]);
    });

    it("refuses to publish once its own lease has run out", async () => {
      await createPost(db.pool, user, [realX]);
      const deps = testDeps(db.pool);
      deps.x.onPublish = async (job, ctx) => {
        await db.pool.query("update post_targets set lease_expires_at = now() - interval '1 second' where id = $1", [job.targetId]);
        await ctx.beforePublishCall();
        return deps.x.land(job);
      };
      await new Worker(deps).runOnce();
      expect(deps.x.posts.length).toBe(0);
    });

    it("stops requeueing a post that keeps getting interrupted", async () => {
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const id = targetIds[0];
      const deps = testDeps(db.pool);
      for (let i = 0; i < 6; i++) {
        // A worker claims the post and dies before doing anything.
        const claims = await claimDue(testDeps(db.pool), 1);
        expect(claims.length).toBe(1);
        await elapse(db.pool);
        const { claimStale } = await import("../../worker/claim");
        const { recoverClaim } = await import("../../worker/process");
        for (const c of await claimStale(deps, 5)) await recoverClaim(deps, c);
      }
      const t = await getTarget(db.pool, id);
      expect(t.status).toBe("failed");
      expect(t.last_error_code).toBe("worker_stopped");
      expect(deps.x.publishCalls).toBe(0);
    });
  });

  describe("platform limits", () => {
    it("holds a post when the account has used its limit, without failing it or using a retry", async () => {
      await db.pool.query(
        `insert into usage_events (account_id, user_id, platform, kind, occurred_at)
         select $1, $2, 'x', 'publish', now() - interval '5 minutes' from generate_series(1, 100)`,
        [realX.id, user],
      );
      const { targetIds } = await createPost(db.pool, user, [realX]);
      const deps = testDeps(db.pool);
      await new Worker(deps).runOnce();

      const t = await getTarget(db.pool, targetIds[0]);
      expect(t.status).toBe("scheduled");
      expect(t.attempt_count).toBe(0);
      expect(t.error_kind).toBe("rate_limit");
      expect(t.last_error_message).toContain("100 posts per 15 minutes");
      // Free again when the oldest of the 100 leaves the 15 minute window.
      const wait = t.next_attempt_at.getTime() - Date.now();
      expect(wait).toBeGreaterThan(9 * 60_000);
      expect(wait).toBeLessThan(11 * 60_000);
      expect(deps.x.publishCalls).toBe(0);
      expect((await getAttempts(db.pool, targetIds[0])).map((a) => a.outcome)).toEqual(["deferred"]);
      expect(deps.captured.emails.length).toBe(0);
    });

    it("never lets concurrent publishes take an account past its limit", async () => {
      await db.pool.query(
        `insert into usage_events (account_id, user_id, platform, kind, occurred_at)
         select $1, $2, 'x', 'publish', now() - interval '5 minutes' from generate_series(1, 97)`,
        [realX.id, user],
      );
      for (let i = 0; i < 8; i++) await createPost(db.pool, user, [realX], { caption: `burst ${i}` });
      const platform = fakePlatform();
      const workers = [1, 2].map(() => new Worker(testDeps(db.pool, {}, { x: platform })));
      await Promise.all(workers.map((w) => w.runOnce()));

      expect(platform.posts.length).toBe(3);
      const statuses = await db.pool.query("select status, count(*)::int as n from post_targets where account_id = $1 group by status order by status", [realX.id]);
      expect(statuses.rows).toEqual([
        { status: "scheduled", n: 5 },
        { status: "published", n: 3 },
      ]);
    });

    it("pauses the whole account when the platform reports a rate limit", async () => {
      const a = await createPost(db.pool, user, [realX], { caption: "first" });
      const deps = testDeps(db.pool);
      const reset = new Date(Date.now() + 12 * 60_000);
      deps.x.onPublish = async () => {
        throw new PublishError("rate_limit", "X rate limit hit while creating the post", { code: 429, retryAt: reset });
      };
      const worker = new Worker(deps);
      await worker.runOnce();

      const t = await getTarget(db.pool, a.targetIds[0]);
      expect(t.status).toBe("scheduled");
      expect(t.attempt_count).toBe(0);
      expect(Math.abs(t.next_attempt_at.getTime() - reset.getTime())).toBeLessThan(1000);
      const account = (await db.pool.query("select rate_limited_until from social_accounts where id = $1", [realX.id])).rows[0];
      expect(Math.abs(account.rate_limited_until.getTime() - reset.getTime())).toBeLessThan(1000);

      const b = await createPost(db.pool, user, [realX], { caption: "second" });
      expect((await worker.runOnce()).claimed).toBe(0);
      expect((await getTarget(db.pool, b.targetIds[0])).status).toBe("scheduled");
      expect(deps.x.publishCalls).toBe(1);
    });
  });

  describe("alerts", () => {
    it("keeps trying a failed email and stops after five tries", async () => {
      await createPost(db.pool, user, [realX]);
      let tries = 0;
      const deps = testDeps(db.pool, {
        sendEmail: async () => {
          tries++;
          throw new Error("Email provider returned 500");
        },
      });
      script.rejected(deps.x);
      await new Worker(deps).runOnce();
      for (let i = 0; i < 8; i++) await deliverNotifications(deps);
      expect(tries).toBe(5);
      const n = await notifications(db, user);
      expect(n.map((x) => x.status)).toEqual(["failed"]);
    });

    it("records the alert without sending when email is off or not configured", async () => {
      await createPost(db.pool, user, [realX]);
      const silent = testDeps(db.pool, { sendEmail: null });
      script.rejected(silent.x);
      await new Worker(silent).runOnce();
      expect((await notifications(db, user)).map((x) => x.status)).toEqual(["skipped"]);

      const other = await createUser(db.pool);
      await db.pool.query("update users set email_alerts = false where id = $1", [other]);
      const account = await createAccount(db.pool, other, "x");
      await createPost(db.pool, other, [account]);
      const deps = testDeps(db.pool);
      script.rejected(deps.x);
      await new Worker(deps).runOnce();
      expect((await notifications(db, other)).map((x) => x.status)).toEqual(["skipped"]);
      expect(deps.captured.emails.length).toBe(0);
    });

    it("sends to the alert address when one is set", async () => {
      await db.pool.query("update users set alert_email = 'ops@example.com' where id = $1", [user]);
      await createPost(db.pool, user, [realX]);
      const deps = testDeps(db.pool);
      script.rejected(deps.x);
      await new Worker(deps).runOnce();
      expect(deps.captured.emails.map((e) => e.to)).toEqual(["ops@example.com"]);
      // The time in the email is in the owner's timezone.
      expect(deps.captured.emails[0].text).toContain("(America/New_York)");
    });
  });

  it("refuses an Instagram post with no media before calling Instagram", async () => {
    const ig = await createAccount(db.pool, user, "instagram");
    const media = await createMedia(db.pool, user);
    const withMedia = await createPost(db.pool, user, [ig], { mediaIds: [media] });
    const without = await createPost(db.pool, user, [ig]);
    const deps = testDeps(db.pool);
    await new Worker(deps).runOnce();
    expect(deps.instagram.publishCalls).toBe(1);
    expect((await getTarget(db.pool, withMedia.targetIds[0])).status).toBe("published");
    const bare = await getTarget(db.pool, without.targetIds[0]);
    expect(bare.status).toBe("failed");
    expect(bare.error_kind).toBe("validation");
  });
});
