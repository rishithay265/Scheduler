// Publishes to Instagram: create a media container from a URL Meta can
// fetch, poll until it is ready, then publish it.

import { createHash } from "node:crypto";
import { PublishError, errorText } from "../../src/lib/platforms/errors";
import {
  igContainerStatus,
  igCreateContainer,
  igPermalink,
  igPublishContainer,
  igPublishingLimit,
  igRecentMedia,
} from "../../src/lib/platforms/instagram";
import { INSTAGRAM_LIMITS } from "../../src/lib/platforms/limits";
import type { Job, JobMedia, PublishContext, PublishResult, Publisher, ReconcileInfo, Reconciled } from "../types";

/** Long enough for Meta to download a large video. */
const SIGNED_URL_SECONDS = 2 * 60 * 60;

/** Identifies what a container was built from, so it is reused only for the same caption and files. */
export function containerFingerprint(job: Pick<Job, "caption" | "media">): string {
  const h = createHash("sha256");
  h.update(job.caption);
  for (const m of job.media) h.update(`\n${m.id}:${m.sizeBytes}`);
  return h.digest("hex").slice(0, 32);
}

function itemParams(m: JobMedia, url: string, opts: { child: boolean; caption?: string }): Record<string, string> {
  const p: Record<string, string> = {};
  if (m.kind === "video") {
    p.video_url = url;
    // A single video is published as a reel. Inside a carousel it is a plain video.
    p.media_type = opts.child ? "VIDEO" : "REELS";
  } else {
    p.image_url = url;
  }
  if (opts.child) p.is_carousel_item = "true";
  else if (opts.caption) p.caption = opts.caption;
  return p;
}

async function waitUntilFinished(containerId: string, ctx: PublishContext, what: string): Promise<void> {
  const schedule = INSTAGRAM_LIMITS.containerPollScheduleSec;
  let elapsed = 0;
  for (const at of schedule) {
    if (at > elapsed) {
      await ctx.sleep((at - elapsed) * 1000);
      elapsed = at;
    }
    const { status, detail } = await igContainerStatus(containerId, ctx.token, ctx.fetch);
    if (status === "FINISHED") return;
    if (status === "ERROR") throw new PublishError("validation", `Instagram could not process ${what}: ${detail ?? "no reason given"}`, { code: "container_error" });
    if (status === "EXPIRED") throw new PublishError("transient", `Instagram's copy of ${what} expired before it was published`, { code: "container_expired" });
    if (status === "PUBLISHED") throw new PublishError("unknown_outcome", `Instagram reports ${what} as already published`, { code: "container_published" });
  }
  // Still processing. The container is saved, so the retry picks it up where this left off.
  throw new PublishError("transient", `Instagram was still processing ${what} after ${schedule[schedule.length - 1] / 60} minutes`, { code: "container_slow" });
}

async function permalinkOrNull(mediaId: string, ctx: PublishContext): Promise<string | null> {
  try {
    return await igPermalink(mediaId, ctx.token, ctx.fetch);
  } catch (e) {
    // The post is live. A missing link is not worth failing over.
    ctx.log.warn("could not read the Instagram permalink", { error: errorText(e) });
    return null;
  }
}

export function createInstagramPublisher(): Publisher {
  return {
    async publish(job: Job, ctx: PublishContext): Promise<PublishResult> {
      const igUser = job.account.platformUserId;
      if (job.media.length === 0) throw new PublishError("validation", "Instagram posts need at least one image or video", { code: "no_media" });

      // Meta's own count of what this account has published in the last 24 hours.
      let dailyLimit: number | undefined;
      try {
        const quota = await igPublishingLimit(igUser, ctx.token, ctx.fetch);
        if (quota.total !== null) {
          dailyLimit = quota.total;
          if (quota.used >= quota.total) {
            throw new PublishError("rate_limit", `Instagram's limit of ${quota.total} posts per 24 hours is used up for this account`, {
              code: "local_limit",
              retryAt: new Date(Date.now() + 60 * 60_000),
            });
          }
        }
      } catch (e) {
        if (e instanceof PublishError && (e.kind === "rate_limit" || e.kind === "auth")) throw e;
        // Could not read the live figure. The worker's own count, at the lower documented limit, applies.
        ctx.log.warn("could not read Instagram's publishing limit", { error: errorText(e) });
      }

      const fingerprint = containerFingerprint(job);
      let containerId = job.containerId && job.containerFingerprint === fingerprint ? job.containerId : null;

      if (containerId) {
        // A container from an earlier try. Use it only if Instagram still has it and has not published it.
        const { status } = await igContainerStatus(containerId, ctx.token, ctx.fetch).catch(() => ({ status: "EXPIRED" as const }));
        if (status === "PUBLISHED") {
          throw new PublishError("unknown_outcome", "An earlier try's media container is already published on Instagram", { code: "container_published" });
        }
        if (status === "ERROR" || status === "EXPIRED") containerId = null;
      }

      if (!containerId) {
        if (job.media.length === 1) {
          const url = await ctx.media.signedUrl(job.media[0].storagePath, SIGNED_URL_SECONDS);
          await ctx.recordUsage("container");
          containerId = await igCreateContainer(igUser, ctx.token, itemParams(job.media[0], url, { child: false, caption: job.caption }), ctx.fetch);
        } else {
          const children: string[] = [];
          for (const m of job.media) {
            const url = await ctx.media.signedUrl(m.storagePath, SIGNED_URL_SECONDS);
            await ctx.recordUsage("container");
            const child = await igCreateContainer(igUser, ctx.token, itemParams(m, url, { child: true }), ctx.fetch);
            // Videos inside a carousel are processed before the carousel can be built.
            if (m.kind === "video") await waitUntilFinished(child, ctx, m.filename);
            children.push(child);
          }
          await ctx.recordUsage("container");
          const params: Record<string, string> = { media_type: "CAROUSEL", children: children.join(",") };
          if (job.caption) params.caption = job.caption;
          containerId = await igCreateContainer(igUser, ctx.token, params, ctx.fetch);
        }
        await ctx.saveContainer(containerId, fingerprint);
      }

      await waitUntilFinished(containerId, ctx, "this post's media");

      await ctx.beforePublishCall({ dailyLimit });
      const mediaId = await igPublishContainer(igUser, ctx.token, containerId, ctx.fetch);
      return { postId: mediaId, url: await permalinkOrNull(mediaId, ctx) };
    },

    /**
     * A container publishes at most once, and its status says whether it has.
     * PUBLISHED: the post is live. FINISHED: it is not, and publishing is safe.
     */
    async reconcile(job: Job, info: ReconcileInfo, ctx: PublishContext): Promise<Reconciled> {
      if (!job.containerId) return { state: "unknown", reason: "No media container was recorded for this post" };
      try {
        let { status } = await igContainerStatus(job.containerId, ctx.token, ctx.fetch);
        if (status === "IN_PROGRESS") {
          await ctx.sleep(15_000);
          status = (await igContainerStatus(job.containerId, ctx.token, ctx.fetch)).status;
        }
        if (status === "FINISHED") return { state: "not_published" };
        if (status !== "PUBLISHED") return { state: "unknown", reason: `Instagram reports the media container as ${status}` };

        // Live. Find the post to record its id and link.
        const since = info.requestedAt.getTime() - 5 * 60_000;
        const recent = await igRecentMedia(job.account.platformUserId, ctx.token, ctx.fetch).catch(() => []);
        const wanted = job.caption.trim();
        const hit = recent.find((m) => (m.caption ?? "").trim() === wanted && (!m.timestamp || new Date(m.timestamp).getTime() >= since));
        if (hit) return { state: "published", postId: hit.id, url: hit.permalink };
        // Published for certain, but the post itself could not be picked out. Record it without a link.
        return { state: "published", postId: `container:${job.containerId}`, url: null };
      } catch (e) {
        return { state: "unknown", reason: `Could not read the media container's status: ${errorText(e)}` };
      }
    },
  };
}
