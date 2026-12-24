// Publishes to X: upload each media file, then create the post.

import { errorText } from "../../src/lib/platforms/errors";
import { normalizePostText, xCreatePost, xPostUrl, xRecentPosts, xUploadMedia } from "../../src/lib/platforms/x";
import type { Job, PublishContext, PublishResult, Publisher, ReconcileInfo, Reconciled } from "../types";

/** How long after a publish call a missing post counts as "not there". */
const SETTLE_MS = 60_000;
/** Allowance for the database clock and X's clock disagreeing. */
const SKEW_MS = 2 * 60_000;

export function createXPublisher(): Publisher {
  return {
    async publish(job: Job, ctx: PublishContext): Promise<PublishResult> {
      // Uploads are safe to repeat: unused media ids just expire.
      const mediaIds: string[] = [];
      for (const m of job.media) {
        mediaIds.push(
          await xUploadMedia(
            ctx.token,
            { filename: m.filename, mimeType: m.mimeType, kind: m.kind, sizeBytes: m.sizeBytes, read: (start, end) => ctx.media.readRange(m.storagePath, start, end) },
            ctx.fetch,
            ctx.sleep,
          ),
        );
      }
      await ctx.beforePublishCall();
      const { id } = await xCreatePost(ctx.token, { text: job.caption, mediaIds }, ctx.fetch);
      return { postId: id, url: xPostUrl(job.account.username, id) };
    },

    /**
     * Reads the account's own recent posts and looks for this one by text.
     * A post that is absent a minute after the call was sent is taken as not
     * published. Any failure to read means "unknown", never "not published".
     */
    async reconcile(job: Job, info: ReconcileInfo, ctx: PublishContext): Promise<Reconciled> {
      const wanted = normalizePostText(job.caption);
      const since = new Date(info.requestedAt.getTime() - SKEW_MS);
      const find = async () => {
        const posts = await xRecentPosts(ctx.token, job.account.platformUserId, since, ctx.fetch);
        return posts.find((p) => normalizePostText(p.text) === wanted) ?? null;
      };
      try {
        let hit = await find();
        if (!hit) {
          const waited = Date.now() - info.requestedAt.getTime();
          if (waited < SETTLE_MS) {
            // Too soon to trust an empty result: a slow request may still land.
            await ctx.sleep(SETTLE_MS - waited);
            hit = await find();
          }
        }
        if (hit) return { state: "published", postId: hit.id, url: xPostUrl(job.account.username, hit.id) };
        return { state: "not_published" };
      } catch (e) {
        return { state: "unknown", reason: `Could not read the account's recent posts: ${errorText(e)}` };
      }
    },
  };
}
