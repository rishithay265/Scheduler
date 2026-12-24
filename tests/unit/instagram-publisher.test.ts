import { describe, expect, it } from "vitest";
import { PublishError } from "@/lib/platforms/errors";
import { igAuthorizeUrl, igExchangeCode, igInspectToken, igListAccounts } from "@/lib/platforms/instagram";
import { containerFingerprint, createInstagramPublisher } from "../../worker/publishers/instagram";
import type { JobMedia } from "../../worker/types";
import { fakeHttp, json, testContext, testJob } from "../helpers/http";

const photo: JobMedia = { id: "m1", storagePath: "user-1/a/photo.jpg", filename: "photo.jpg", mimeType: "image/jpeg", kind: "image", sizeBytes: 500_000, width: 1080, height: 1080, durationMs: null };
const photo2: JobMedia = { ...photo, id: "m3", storagePath: "user-1/c/two.jpg", filename: "two.jpg" };
const clip: JobMedia = { id: "m2", storagePath: "user-1/b/clip.mp4", filename: "clip.mp4", mimeType: "video/mp4", kind: "video", sizeBytes: 5_000_000, width: 1080, height: 1920, durationMs: 9000 };

const IG = "17841400000000000";
const V = "/v27.0";
const publisher = createInstagramPublisher();
const igJob = (overrides = {}) =>
  testJob({ platform: "instagram", caption: "Morning light #photo", media: [photo], account: { id: "account-1", userId: "user-1", platform: "instagram", platformUserId: IG, username: "studio", status: "active" }, ...overrides });
const quota = (used = 3, total = 100) => json({ data: [{ quota_usage: used, config: { quota_total: total, quota_duration: 86400 } }] });
const failure = async (p: Promise<unknown>) => {
  const e = await p.catch((x) => x);
  expect(e).toBeInstanceOf(PublishError);
  return e as PublishError;
};

describe("Instagram publisher", () => {
  it("creates a container from a fetchable URL, waits until it is ready, then publishes", async () => {
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`POST ${V}/${IG}/media`]: () => json({ id: "c1" }),
      [`GET ${V}/c1`]: () => json({ status_code: "FINISHED", id: "c1" }),
      [`POST ${V}/${IG}/media_publish`]: () => json({ id: "ig_media_9" }),
      [`GET ${V}/ig_media_9`]: () => json({ permalink: "https://www.instagram.com/p/AbC123/", id: "ig_media_9" }),
    });
    const { ctx, events } = testContext(http.fetch);
    const result = await publisher.publish(igJob(), ctx);

    expect(result).toEqual({ postId: "ig_media_9", url: "https://www.instagram.com/p/AbC123/" });
    expect(events).toEqual([
      `GET ${V}/${IG}/content_publishing_limit`,
      "usage container",
      `POST ${V}/${IG}/media`,
      "save c1 32",
      `GET ${V}/c1`,
      // Meta's live limit is passed along, and the marker comes right before the publish call.
      "marker dailyLimit=100",
      `POST ${V}/${IG}/media_publish`,
      `GET ${V}/ig_media_9`,
    ]);
    const create = http.calls.find((c) => c.method === "POST" && c.path.endsWith("/media"))!;
    expect(create.url.startsWith("https://graph.facebook.com/")).toBe(true);
    expect(create.body).toEqual({ image_url: "https://storage.test/user-1/a/photo.jpg?token=signed", caption: "Morning light #photo", access_token: "secret-access-token" });
    expect(http.calls.find((c) => c.path.endsWith("/media_publish"))!.body).toEqual({ creation_id: "c1", access_token: "secret-access-token" });
  });

  it("publishes a single video as a reel and polls on the documented schedule", async () => {
    let reads = 0;
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`POST ${V}/${IG}/media`]: () => json({ id: "c2" }),
      [`GET ${V}/c2`]: () => json({ status_code: ++reads < 4 ? "IN_PROGRESS" : "FINISHED" }),
      [`POST ${V}/${IG}/media_publish`]: () => json({ id: "reel_1" }),
      [`GET ${V}/reel_1`]: () => json({ permalink: "https://www.instagram.com/reel/XyZ/" }),
    });
    const { ctx, sleeps } = testContext(http.fetch);
    const result = await publisher.publish(igJob({ media: [clip] }), ctx);

    expect(result.url).toBe("https://www.instagram.com/reel/XyZ/");
    expect(http.calls.find((c) => c.method === "POST" && c.path.endsWith("/media"))!.body).toMatchObject({ media_type: "REELS", video_url: "https://storage.test/user-1/b/clip.mp4?token=signed" });
    // Checked at 0, 5, 15 and 30 seconds after the container was created.
    expect(sleeps).toEqual([5000, 10000, 15000]);
  });

  it("builds a carousel from child containers", async () => {
    let n = 0;
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`POST ${V}/${IG}/media`]: () => json({ id: `c${++n}` }),
      [`re:^GET ${V}/c\\d$`]: () => json({ status_code: "FINISHED" }),
      [`POST ${V}/${IG}/media_publish`]: () => json({ id: "car_1" }),
      [`GET ${V}/car_1`]: () => json({ permalink: "https://www.instagram.com/p/Car/" }),
    });
    const { ctx, events } = testContext(http.fetch);
    await publisher.publish(igJob({ media: [photo, clip, photo2] }), ctx);

    const creates = http.calls.filter((c) => c.method === "POST" && c.path.endsWith("/media")).map((c) => c.body as Record<string, string>);
    expect(creates.length).toBe(4);
    expect(creates[0]).toMatchObject({ is_carousel_item: "true", image_url: expect.stringContaining("photo.jpg") });
    expect(creates[0].caption).toBeUndefined();
    expect(creates[1]).toMatchObject({ is_carousel_item: "true", media_type: "VIDEO" });
    expect(creates[3]).toMatchObject({ media_type: "CAROUSEL", children: "c1,c2,c3", caption: "Morning light #photo" });
    // Every container counts against the 400-a-day container limit: three children and the carousel.
    expect(events.filter((e) => e === "usage container").length).toBe(4);
    expect(events).toContain("save c4 32");
    expect(http.calls.find((c) => c.path.endsWith("/media_publish"))!.body).toMatchObject({ creation_id: "c4" });
  });

  it("holds the post when Meta says the daily limit is used up, before creating anything", async () => {
    const http = fakeHttp({ [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(50, 50) });
    const { ctx, events } = testContext(http.fetch);
    const e = await failure(publisher.publish(igJob(), ctx));
    expect(e.kind).toBe("rate_limit");
    expect(e.retryAt!.getTime()).toBeGreaterThan(Date.now());
    expect(events).toEqual([`GET ${V}/${IG}/content_publishing_limit`]);
  });

  it("falls back to its own count when the live limit cannot be read", async () => {
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => json({ error: { message: "An unknown error occurred", code: 1, is_transient: true } }, 500),
      [`POST ${V}/${IG}/media`]: () => json({ id: "c1" }),
      [`GET ${V}/c1`]: () => json({ status_code: "FINISHED" }),
      [`POST ${V}/${IG}/media_publish`]: () => json({ id: "m" }),
      [`GET ${V}/m`]: () => json({ permalink: "https://www.instagram.com/p/M/" }),
    });
    const { ctx, events } = testContext(http.fetch);
    await publisher.publish(igJob(), ctx);
    // No dailyLimit passed, so the worker applies the lower documented limit to its own count.
    expect(events).toContain("marker");
  });

  it("fails without publishing when Instagram cannot process the media", async () => {
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`POST ${V}/${IG}/media`]: () => json({ id: "c1" }),
      [`GET ${V}/c1`]: () => json({ status_code: "ERROR", status: "Error: Media format not supported (2207026)" }),
    });
    const { ctx, events } = testContext(http.fetch);
    const e = await failure(publisher.publish(igJob(), ctx));
    expect(e.kind).toBe("validation");
    expect(e.message).toContain("2207026");
    expect(events.some((x) => x.startsWith("marker"))).toBe(false);
  });

  it("retries later, keeping the container, when processing outlasts five minutes", async () => {
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`POST ${V}/${IG}/media`]: () => json({ id: "c1" }),
      [`GET ${V}/c1`]: () => json({ status_code: "IN_PROGRESS" }),
    });
    const { ctx, events, sleeps } = testContext(http.fetch);
    const e = await failure(publisher.publish(igJob({ media: [clip] }), ctx));
    expect(e.kind).toBe("transient");
    expect(e.code).toBe("container_slow");
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(300_000);
    expect(events).toContain("save c1 32");
    expect(events.some((x) => x.startsWith("marker"))).toBe(false);
  });

  it("reuses the container from an earlier try when the post has not changed", async () => {
    const job = igJob({ media: [clip] });
    job.containerId = "c_old";
    job.containerFingerprint = containerFingerprint(job);
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`GET ${V}/c_old`]: () => json({ status_code: "FINISHED" }),
      [`POST ${V}/${IG}/media_publish`]: () => json({ id: "m" }),
      [`GET ${V}/m`]: () => json({ permalink: "https://www.instagram.com/reel/M/" }),
    });
    const { ctx, events } = testContext(http.fetch);
    await publisher.publish(job, ctx);
    expect(http.paths()).not.toContain(`POST ${V}/${IG}/media`);
    expect(events).not.toContain("usage container");
    expect(http.calls.find((c) => c.path.endsWith("/media_publish"))!.body).toMatchObject({ creation_id: "c_old" });
  });

  it("builds a new container when the caption or media changed since the earlier try", async () => {
    const job = igJob();
    job.containerId = "c_old";
    job.containerFingerprint = containerFingerprint({ caption: "the old caption", media: job.media });
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`POST ${V}/${IG}/media`]: () => json({ id: "c_new" }),
      [`GET ${V}/c_new`]: () => json({ status_code: "FINISHED" }),
      [`POST ${V}/${IG}/media_publish`]: () => json({ id: "m" }),
      [`GET ${V}/m`]: () => json({ permalink: "https://www.instagram.com/p/M/" }),
    });
    const { ctx } = testContext(http.fetch);
    await publisher.publish(job, ctx);
    expect(http.calls.find((c) => c.path.endsWith("/media_publish"))!.body).toMatchObject({ creation_id: "c_new" });
  });

  it("refuses to publish again when an earlier container already went live", async () => {
    const job = igJob();
    job.containerId = "c_old";
    job.containerFingerprint = containerFingerprint(job);
    const http = fakeHttp({
      [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
      [`GET ${V}/c_old`]: () => json({ status_code: "PUBLISHED" }),
    });
    const { ctx, events } = testContext(http.fetch);
    const e = await failure(publisher.publish(job, ctx));
    expect(e.kind).toBe("unknown_outcome");
    expect(http.paths()).not.toContain(`POST ${V}/${IG}/media_publish`);
    expect(events.some((x) => x.startsWith("marker"))).toBe(false);
  });

  describe("classifies what the publish call returns", () => {
    const publishWith = async (respond: () => Response) => {
      const http = fakeHttp({
        [`GET ${V}/${IG}/content_publishing_limit`]: () => quota(),
        [`POST ${V}/${IG}/media`]: () => json({ id: "c1" }),
        [`GET ${V}/c1`]: () => json({ status_code: "FINISHED" }),
        [`POST ${V}/${IG}/media_publish`]: respond,
      });
      const { ctx } = testContext(http.fetch);
      return failure(publisher.publish(igJob(), ctx));
    };

    it("an expired token is a dead login", async () => {
      const e = await publishWith(() => json({ error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190, error_subcode: 463 } }, 400));
      expect(e.kind).toBe("auth");
      expect(e.code).toBe("190/463");
    });

    it("the daily publishing limit defers the post", async () => {
      const e = await publishWith(() => json({ error: { message: "Application request limit reached", code: 9, error_subcode: 2207042 } }, 400));
      expect(e.kind).toBe("rate_limit");
    });

    it("a bad request is a rejection, never retried", async () => {
      const e = await publishWith(() => json({ error: { message: "Invalid parameter", type: "IGApiException", code: 100, error_user_msg: "The aspect ratio is not supported." } }, 400));
      expect(e.kind).toBe("validation");
      expect(e.message).toContain("aspect ratio");
    });

    it("a server error leaves the result unknown", async () => {
      const e = await publishWith(() => json({ error: { message: "An unexpected error has occurred", code: 2, is_transient: true } }, 500));
      expect(e.kind).toBe("unknown_outcome");
    });

    it("never puts the token in an error message", async () => {
      const e = await publishWith(() => {
        throw new TypeError("fetch failed");
      });
      expect(e.kind).toBe("unknown_outcome");
      expect(e.message).not.toContain("secret-access-token");
    });
  });

  describe("checking a publish with no answer", () => {
    const job = () => {
      const j = igJob();
      j.containerId = "c1";
      return j;
    };
    const info = { requestedAt: new Date(Date.now() - 60_000) };

    it("records the post when the container says PUBLISHED", async () => {
      const http = fakeHttp({
        [`GET ${V}/c1`]: () => json({ status_code: "PUBLISHED" }),
        [`GET ${V}/${IG}/media`]: () =>
          json({
            data: [
              { id: "new_1", caption: "Morning light #photo", permalink: "https://www.instagram.com/p/New/", timestamp: new Date().toISOString() },
              { id: "old_1", caption: "Morning light #photo", permalink: "https://www.instagram.com/p/Old/", timestamp: "2026-01-01T00:00:00+0000" },
            ],
          }),
      });
      const { ctx } = testContext(http.fetch);
      expect(await publisher.reconcile(job(), info, ctx)).toEqual({ state: "published", postId: "new_1", url: "https://www.instagram.com/p/New/" });
    });

    it("still records it as published when the post cannot be picked out of the feed", async () => {
      const http = fakeHttp({
        [`GET ${V}/c1`]: () => json({ status_code: "PUBLISHED" }),
        [`GET ${V}/${IG}/media`]: () => json({ data: [] }),
      });
      const { ctx } = testContext(http.fetch);
      expect(await publisher.reconcile(job(), info, ctx)).toEqual({ state: "published", postId: "container:c1", url: null });
    });

    it("says not published when the container is still only FINISHED", async () => {
      const http = fakeHttp({ [`GET ${V}/c1`]: () => json({ status_code: "FINISHED" }) });
      const { ctx } = testContext(http.fetch);
      expect(await publisher.reconcile(job(), info, ctx)).toEqual({ state: "not_published" });
    });

    it("says unknown when the status cannot be read or there is no container", async () => {
      const http = fakeHttp({ [`GET ${V}/c1`]: () => json({ error: { message: "oops", code: 2 } }, 500) });
      const { ctx } = testContext(http.fetch);
      expect((await publisher.reconcile(job(), info, ctx)).state).toBe("unknown");
      expect((await publisher.reconcile(igJob(), info, ctx)).state).toBe("unknown");
    });
  });

  it("builds the Unified login URL from the configuration, with no scope", () => {
    const u = new URL(igAuthorizeUrl({ appId: "123", configId: "cfg-9", redirectUri: "https://app.test/api/oauth/instagram/callback", state: "st" }));
    expect(u.origin + u.pathname).toBe("https://www.facebook.com/dialog/oauth");
    expect(u.searchParams.get("client_id")).toBe("123");
    expect(u.searchParams.get("config_id")).toBe("cfg-9");
    expect(u.searchParams.get("redirect_uri")).toBe("https://app.test/api/oauth/instagram/callback");
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("state")).toBe("st");
    expect(u.searchParams.get("override_default_response_type")).toBe("true");
    expect(u.searchParams.get("prompt")).toBe("login");
    expect(u.searchParams.has("scope")).toBe(false);
  });

  it("exchanges the login code for a system-user token, which may never expire", async () => {
    const app = { appId: "123", appSecret: "sec" };
    const now = new Date("2026-12-24T00:00:00Z");
    const never = fakeHttp({ [`GET ${V}/oauth/access_token`]: () => json({ access_token: "suat-1", token_type: "bearer" }) });
    expect(await igExchangeCode(app, { code: "AQB123", redirectUri: "https://app.test/cb" }, never.fetch, now)).toEqual({ accessToken: "suat-1", expiresAt: null });
    const q = new URL(never.calls[0].url);
    expect(q.origin).toBe("https://graph.facebook.com");
    expect(Object.fromEntries(q.searchParams)).toEqual({ client_id: "123", client_secret: "sec", redirect_uri: "https://app.test/cb", code: "AQB123" });

    const sixty = fakeHttp({ [`GET ${V}/oauth/access_token`]: () => json({ access_token: "suat-2", token_type: "bearer", expires_in: 5184000 }) });
    const out = await igExchangeCode(app, { code: "c", redirectUri: "https://app.test/cb" }, sixty.fetch, now);
    expect(out.expiresAt?.toISOString()).toBe("2027-02-22T00:00:00.000Z");
  });

  it("reads the granted permissions and expiry from Meta", async () => {
    const http = fakeHttp({
      [`GET ${V}/debug_token`]: () => json({ data: { app_id: "123", is_valid: true, expires_at: 0, scopes: ["instagram_basic", "instagram_content_publish", "ads_read"] } }),
    });
    const info = await igInspectToken({ appId: "123", appSecret: "sec" }, "suat-1", http.fetch);
    expect(info).toEqual({ valid: true, scopes: ["instagram_basic", "instagram_content_publish", "ads_read"], expiresAt: null });
    const q = new URL(http.calls[0].url);
    expect(q.searchParams.get("input_token")).toBe("suat-1");
    expect(q.searchParams.get("access_token")).toBe("123|sec");
  });

  it("lists every Instagram account the login granted, across pages", async () => {
    let page = 0;
    const http = fakeHttp({
      [`GET ${V}/me/assigned_instagram_accounts`]: () =>
        ++page === 1
          ? json({ data: [{ id: "1784140001", username: "studio", name: "Studio", profile_picture_url: "https://cdn.test/a.jpg" }], paging: { cursors: { after: "CUR" }, next: "https://graph.facebook.com/next" } })
          : json({ data: [{ id: "1784140002", username: "shop" }], paging: { cursors: { after: "END" } } }),
    });
    expect(await igListAccounts("suat-1", http.fetch)).toEqual([
      { id: "1784140001", username: "studio", name: "Studio", avatarUrl: "https://cdn.test/a.jpg" },
      { id: "1784140002", username: "shop", name: null, avatarUrl: null },
    ]);
    expect(http.calls.length).toBe(2);
    expect(new URL(http.calls[1].url).searchParams.get("after")).toBe("CUR");
  });
});
