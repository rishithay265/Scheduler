import { describe, expect, it } from "vitest";
import { PublishError } from "@/lib/platforms/errors";
import { normalizePostText, xAuthorizeUrl } from "@/lib/platforms/x";
import { createXPublisher } from "../../worker/publishers/x";
import type { JobMedia } from "../../worker/types";
import { fakeHttp, json, testContext, testJob } from "../helpers/http";

const MB = 1024 * 1024;
const image: JobMedia = { id: "m1", storagePath: "user-1/a/photo.jpg", filename: "photo.jpg", mimeType: "image/jpeg", kind: "image", sizeBytes: 9 * MB, width: 1200, height: 675, durationMs: null };
const video: JobMedia = { id: "m2", storagePath: "user-1/b/clip.mp4", filename: "clip.mp4", mimeType: "video/mp4", kind: "video", sizeBytes: 2 * MB, width: 1280, height: 720, durationMs: 8000 };

const publisher = createXPublisher();
const created = (id = "1900000000000000001") => json({ data: { id, text: "hello world" } }, 201);
const failure = async (p: Promise<unknown>) => {
  const e = await p.catch((x) => x);
  expect(e).toBeInstanceOf(PublishError);
  return e as PublishError;
};

describe("X publisher", () => {
  it("creates a text post and returns its link", async () => {
    const http = fakeHttp({ "POST /2/tweets": () => created() });
    const { ctx, events } = testContext(http.fetch);
    const result = await publisher.publish(testJob({ caption: "hello world" }), ctx);

    expect(result).toEqual({ postId: "1900000000000000001", url: "https://x.com/handle/status/1900000000000000001" });
    // The marker is written immediately before the only call that makes the post public.
    expect(events).toEqual(["marker", "POST /2/tweets"]);
    expect(http.calls[0].url).toBe("https://api.x.com/2/tweets");
    expect(http.calls[0].headers.Authorization).toBe("Bearer secret-access-token");
    expect(http.calls[0].body).toEqual({ text: "hello world" });
  });

  it("uploads an image in 4 MB chunks, then attaches it to the post", async () => {
    const http = fakeHttp({
      "POST /2/media/upload/initialize": () => json({ data: { id: "777", media_key: "3_777" } }),
      "POST /2/media/upload/777/append": () => json({ data: { expires_at: 1 } }),
      "POST /2/media/upload/777/finalize": () => json({ data: { id: "777" } }),
      "POST /2/tweets": () => created(),
    });
    const { ctx, events } = testContext(http.fetch);
    await publisher.publish(testJob({ media: [image] }), ctx);

    expect(events).toEqual([
      "POST /2/media/upload/initialize",
      `read 0-${4 * MB}`,
      "POST /2/media/upload/777/append",
      `read ${4 * MB}-${8 * MB}`,
      "POST /2/media/upload/777/append",
      `read ${8 * MB}-${9 * MB}`,
      "POST /2/media/upload/777/append",
      "POST /2/media/upload/777/finalize",
      "marker",
      "POST /2/tweets",
    ]);
    expect(http.calls[0].body).toEqual({ media_type: "image/jpeg", total_bytes: 9 * MB, media_category: "tweet_image" });
    expect(http.calls.filter((c) => c.path.endsWith("/append")).map((c) => (c.body as { segment_index: string }).segment_index)).toEqual(["0", "1", "2"]);
    expect(http.calls.at(-1)!.body).toEqual({ text: "hello world", media: { media_ids: ["777"] } });
  });

  it("waits for a video to finish processing before posting", async () => {
    let checks = 0;
    const http = fakeHttp({
      "POST /2/media/upload/initialize": () => json({ data: { id: "888" } }),
      "POST /2/media/upload/888/append": () => json({ data: {} }),
      "POST /2/media/upload/888/finalize": () => json({ data: { id: "888", processing_info: { state: "pending", check_after_secs: 3 } } }),
      "GET /2/media/upload": () => {
        checks++;
        return json({ data: { id: "888", processing_info: checks < 2 ? { state: "in_progress", check_after_secs: 5 } : { state: "succeeded" } } });
      },
      "POST /2/tweets": () => created(),
    });
    const { ctx, events, sleeps } = testContext(http.fetch);
    await publisher.publish(testJob({ media: [video] }), ctx);

    expect(http.calls[0].body).toMatchObject({ media_category: "tweet_video", media_type: "video/mp4" });
    expect(sleeps).toEqual([3000, 5000]);
    expect(checks).toBe(2);
    expect(http.calls.find((c) => c.method === "GET")!.query.get("command")).toBe("STATUS");
    expect(events.slice(-2)).toEqual(["marker", "POST /2/tweets"]);
  });

  it("fails without posting when X cannot process the video", async () => {
    const http = fakeHttp({
      "POST /2/media/upload/initialize": () => json({ data: { id: "888" } }),
      "POST /2/media/upload/888/append": () => json({ data: {} }),
      "POST /2/media/upload/888/finalize": () => json({ data: { id: "888", processing_info: { state: "failed", error: { message: "Unsupported codec" } } } }),
    });
    const { ctx, events } = testContext(http.fetch);
    const e = await failure(publisher.publish(testJob({ media: [video] }), ctx));
    expect(e.kind).toBe("validation");
    expect(e.message).toContain("Unsupported codec");
    expect(events).not.toContain("marker");
  });

  it("treats a failed upload as safe to retry", async () => {
    const http = fakeHttp({ "POST /2/media/upload/initialize": () => json({ title: "Service Unavailable" }, 503) });
    const { ctx, events } = testContext(http.fetch);
    const e = await failure(publisher.publish(testJob({ media: [image] }), ctx));
    expect(e.kind).toBe("transient");
    expect(events).not.toContain("marker");
  });

  describe("classifies what the create call returns", () => {
    const publishWith = async (respond: () => Response | Promise<Response>) => {
      const http = fakeHttp({ "POST /2/tweets": respond });
      const { ctx } = testContext(http.fetch);
      return failure(publisher.publish(testJob(), ctx));
    };

    it("401 is a dead login", async () => {
      const e = await publishWith(() => json({ title: "Unauthorized", detail: "Unauthorized", status: 401 }, 401));
      expect(e.kind).toBe("auth");
    });

    it("403 duplicate content is a rejection, never retried", async () => {
      const e = await publishWith(() => json({ title: "Forbidden", detail: "You are not allowed to create a Tweet with duplicate content.", status: 403 }, 403));
      expect(e.kind).toBe("validation");
      expect(e.message).toContain("duplicate content");
    });

    it("429 is a rate limit that waits for the reset time X gives", async () => {
      const reset = Math.floor(Date.now() / 1000) + 420;
      const e = await publishWith(() => json({ title: "Too Many Requests" }, 429, { "x-rate-limit-reset": String(reset) }));
      expect(e.kind).toBe("rate_limit");
      expect(e.retryAt!.getTime()).toBe(reset * 1000);
    });

    it("running out of API credits is not retried", async () => {
      const e = await publishWith(() => json({ title: "CreditsDepleted", detail: "Your account has run out of credits." }, 402));
      expect(e.kind).toBe("validation");
      expect(e.message).toContain("credits");
    });

    it("a 5xx leaves the result unknown, because the post may have been created", async () => {
      const e = await publishWith(() => json({ title: "Service Unavailable" }, 503));
      expect(e.kind).toBe("unknown_outcome");
    });

    it("a timeout or dropped connection leaves the result unknown", async () => {
      const e = await publishWith(() => {
        throw new TypeError("fetch failed");
      });
      expect(e.kind).toBe("unknown_outcome");
    });

    it("a success with no post id leaves the result unknown", async () => {
      const e = await publishWith(() => json({ data: {} }, 201));
      expect(e.kind).toBe("unknown_outcome");
    });

    it("never puts the token in an error message", async () => {
      const e = await publishWith(() => json({ title: "Unauthorized" }, 401));
      expect(e.message).not.toContain("secret-access-token");
    });
  });

  describe("checking a publish with no answer", () => {
    const job = testJob({ caption: "Tom & Jerry <3 https://example.com/watch" });

    it("finds the post by its text, as X rewrites it", async () => {
      const http = fakeHttp({
        "GET /2/users/1001/tweets": () =>
          json({
            data: [
              { id: "5", text: "something else", created_at: "2026-12-24T10:00:05.000Z" },
              { id: "4", text: "Tom &amp; Jerry &lt;3 https://t.co/abc123 https://t.co/media99", created_at: "2026-12-24T10:00:01.000Z" },
            ],
          }),
      });
      const { ctx } = testContext(http.fetch);
      const result = await publisher.reconcile(job, { requestedAt: new Date(Date.now() - 90_000) }, ctx);
      expect(result).toEqual({ state: "published", postId: "4", url: "https://x.com/handle/status/4" });
      // Only looks at posts made since the call was sent, with two minutes' allowance for clock drift.
      const since = new Date(http.calls[0].query.get("start_time")!).getTime();
      expect(Date.now() - since).toBeGreaterThan(200_000);
      expect(Date.now() - since).toBeLessThan(220_000);
    });

    it("says not published when the post is absent a minute after the call", async () => {
      const http = fakeHttp({ "GET /2/users/1001/tweets": () => json({ meta: { result_count: 0 } }) });
      const { ctx, sleeps } = testContext(http.fetch);
      const result = await publisher.reconcile(job, { requestedAt: new Date(Date.now() - 61_000) }, ctx);
      expect(result).toEqual({ state: "not_published" });
      expect(sleeps).toEqual([]);
      expect(http.calls.length).toBe(1);
    });

    it("waits out the rest of the minute and looks again before saying not published", async () => {
      let reads = 0;
      const http = fakeHttp({
        "GET /2/users/1001/tweets": () => {
          reads++;
          return reads === 1 ? json({ meta: { result_count: 0 } }) : json({ data: [{ id: "9", text: "Tom &amp; Jerry &lt;3 https://t.co/x" }] });
        },
      });
      const { ctx, sleeps } = testContext(http.fetch);
      const result = await publisher.reconcile(job, { requestedAt: new Date(Date.now() - 20_000) }, ctx);
      expect(result).toMatchObject({ state: "published", postId: "9" });
      expect(sleeps.length).toBe(1);
      expect(sleeps[0]).toBeGreaterThan(38_000);
      expect(sleeps[0]).toBeLessThanOrEqual(40_000);
    });

    it("says unknown, not 'not published', when the lookup fails", async () => {
      const http = fakeHttp({ "GET /2/users/1001/tweets": () => json({ title: "Service Unavailable" }, 503) });
      const { ctx } = testContext(http.fetch);
      const result = await publisher.reconcile(job, { requestedAt: new Date(Date.now() - 90_000) }, ctx);
      expect(result.state).toBe("unknown");
    });
  });

  it("compares post text the way X stores it", () => {
    expect(normalizePostText("a &amp; b  &lt;c&gt;\n\nhttps://t.co/zzz")).toBe("a & b <c>");
    expect(normalizePostText("a & b <c> https://example.com/long/link")).toBe("a & b <c>");
  });

  it("builds an authorize URL with PKCE and the scopes posting needs", () => {
    const u = new URL(xAuthorizeUrl({ clientId: "cid", redirectUri: "https://app.test/api/oauth/x/callback", state: "st", codeChallenge: "ch" }));
    expect(u.origin + u.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toBe("tweet.read tweet.write users.read media.write offline.access");
    expect(u.searchParams.get("redirect_uri")).toBe("https://app.test/api/oauth/x/callback");
  });
});
