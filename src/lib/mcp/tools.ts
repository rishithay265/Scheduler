import "server-only";
import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getAccounts, getAllPosts, getMedia, getPost, getPostsBetween, getPublishCounts, getSlots } from "../data";
import { INSTAGRAM_LIMITS, X_LIMITS } from "../platforms/limits";
import {
  deletePostsOp,
  duplicatePostsOp,
  reschedulePostOp,
  retryTargetOp,
  savePostOp,
  setPostsStatusOp,
  type OpResult,
  type SaveSchedule,
} from "../post-ops";
import { serverEnv } from "../env";
import { parseTime, parseWhen, utcToLocal } from "../time";
import type { MediaRow, PostWithRelations, SlotRow, SocialAccountRow, TargetStatus } from "../types";
import type { AgentContext } from "./context";
import { importMediaFromUrl, MAX_IMPORT_BYTES } from "./media-import";
import { createUploadUrl, finishUpload, UPLOAD_URL_MINUTES, UploadError } from "./media-upload";

// The tools an AI agent gets. Each one runs as the signed-in user through a
// Supabase client that carries their token, so an agent can only see and
// change what that user could in the web app. Nothing here publishes: the
// worker does that when a scheduled time arrives.

/** A failure the agent should read and act on, as opposed to a bug. */
export class ToolError extends Error {}

const uuid = z.string().uuid();
const STATUSES = ["draft", "scheduled", "publishing", "published", "failed", "needs_review"] as const;
const WHEN_HELP =
  'Either wall-clock time in the user\'s timezone ("2027-01-05 09:00") or ISO 8601 with an offset ("2027-01-05T09:00:00+05:30").';

function unwrap<T>(result: OpResult<T>): T {
  if (!result.ok) throw new ToolError(result.error);
  return result.data;
}

function when(input: string, timezone: string): Date {
  const parsed = parseWhen(input, timezone);
  if (!parsed.ok) throw new ToolError(parsed.error);
  return parsed.utc;
}

const local = (utc: string | null, tz: string) => (utc ? utcToLocal(utc, tz).toFormat("yyyy-LL-dd HH:mm") : null);

export function presentAccount(a: SocialAccountRow) {
  return {
    id: a.id,
    platform: a.platform,
    username: a.username,
    display_name: a.display_name,
    status: a.status,
    status_reason: a.status_reason,
    rate_limited_until: a.rate_limited_until,
  };
}

export function presentMedia(m: MediaRow) {
  return {
    id: m.id,
    filename: m.filename,
    kind: m.kind,
    mime_type: m.mime_type,
    size_bytes: m.size_bytes,
    width: m.width,
    height: m.height,
    duration_ms: m.duration_ms,
    created_at: m.created_at,
  };
}

export function presentPost(post: PostWithRelations, accounts: SocialAccountRow[], timezone: string) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  return {
    id: post.id,
    caption: post.caption,
    media: post.post_media.map((pm) => ({ id: pm.media.id, filename: pm.media.filename, kind: pm.media.kind })),
    created_at: post.created_at,
    targets: post.post_targets.map((t) => ({
      id: t.id,
      account_id: t.account_id,
      account: byId.get(t.account_id)?.username ?? null,
      platform: t.platform,
      status: t.status,
      caption_override: t.caption_override,
      scheduled_at_utc: t.scheduled_at,
      scheduled_at_local: local(t.scheduled_at, timezone),
      published_at_utc: t.published_at,
      live_url: t.platform_post_url,
      attempts: t.attempt_count,
      error: t.last_error_message ? { kind: t.error_kind, code: t.last_error_code, message: t.last_error_message } : null,
    })),
  };
}

export function presentSlot(s: SlotRow) {
  return { id: s.id, time: s.time_of_day.slice(0, 5), weekdays: s.weekdays, active: s.active };
}

const WEEKDAYS_HELP = "ISO weekdays: 1 is Monday, 7 is Sunday.";
const weekdaysField = z.array(z.number().int().min(1).max(7)).min(1).max(7);

function slotTime(input: string): string {
  const t = parseTime(input);
  if (!t) throw new ToolError('Give the time as 24-hour "09:00" or 12-hour "6:30 PM".');
  return `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}:00`;
}

const sortedDays = (days: number[]) => [...new Set(days)].sort((a, b) => a - b);

/** Where the user can add files themselves, in a browser. */
function mediaPageUrl(): string | null {
  try {
    return `${serverEnv.appUrl}/media`;
  } catch {
    return null;
  }
}

type Tool<S extends z.ZodType> = {
  name: string;
  title: string;
  description: string;
  input: S;
  readOnly?: boolean;
  destructive?: boolean;
  run: (args: z.infer<S>, ctx: AgentContext) => Promise<unknown>;
};

const tool = <S extends z.ZodType>(t: Tool<S>) => t;

const postFields = {
  caption: z.string().max(10_000).describe("The caption used for every account that has no override."),
  account_ids: z
    .array(uuid)
    .max(50)
    .describe("Accounts to post to, from list_accounts. One post can go to several Instagram and X accounts."),
  caption_overrides: z
    .array(z.object({ account_id: uuid, caption: z.string().max(10_000) }))
    .max(50)
    .describe("A different caption for specific accounts, for example a shorter one for X (280 characters)."),
  media_ids: z.array(uuid).max(20).describe("Files from list_media or import_media_from_url, in display order."),
  schedule: z
    .enum(["draft", "at", "next_slot"])
    .describe('"draft" saves without scheduling, "at" publishes at `when`, "next_slot" takes the user\'s next free posting slot.'),
  when: z.string().max(40).describe(`Required when schedule is "at". ${WHEN_HELP}`),
};

function scheduleFrom(mode: "draft" | "at" | "next_slot", whenText: string | undefined, tz: string): SaveSchedule {
  if (mode === "next_slot") return { mode: "slot" };
  if (mode === "at") {
    if (!whenText) throw new ToolError('schedule "at" needs `when`.');
    return { mode: "at", at: when(whenText, tz) };
  }
  return { mode: "draft", at: whenText ? when(whenText, tz) : null };
}

function overridesFor(accountIds: string[], overrides: { account_id: string; caption: string }[] | undefined) {
  const map = new Map((overrides ?? []).map((o) => [o.account_id, o.caption]));
  for (const id of map.keys()) {
    if (!accountIds.includes(id)) throw new ToolError(`caption_overrides names account ${id}, which is not in account_ids.`);
  }
  return accountIds.map((accountId) => ({ accountId, captionOverride: map.get(accountId) ?? null }));
}

export const TOOLS = [
  tool({
    name: "get_overview",
    title: "Scheduler overview",
    description:
      "Start here. Returns the user's timezone and current time, connected accounts, posting slots, how many posts are in each status, and the platform rules a post must meet.",
    input: z.object({}),
    readOnly: true,
    async run(_args, { supabase, user }) {
      const [accounts, slots, usage, targets] = await Promise.all([
        getAccounts(supabase),
        getSlots(supabase),
        getPublishCounts(supabase),
        supabase.from("post_targets").select("status").limit(5000),
      ]);
      if (targets.error) throw new Error(targets.error.message);
      const counts: Record<string, number> = {};
      for (const t of targets.data ?? []) counts[t.status] = (counts[t.status] ?? 0) + 1;
      const now = new Date();
      return {
        timezone: user.timezone,
        now_utc: now.toISOString(),
        now_local: local(now.toISOString(), user.timezone),
        accounts: accounts.map((a) => ({ ...presentAccount(a), published_last_24h: usage[a.id] ?? 0 })),
        posting_slots: slots.map(presentSlot),
        post_targets_by_status: counts,
        rules: {
          instagram: {
            caption_max_chars: INSTAGRAM_LIMITS.caption.maxChars,
            max_hashtags: INSTAGRAM_LIMITS.caption.maxHashtags,
            media: "Needs at least one image or video. Images must be JPEG, aspect ratio 4:5 to 1.91:1. Videos post as Reels. Up to 20 items make a carousel.",
            publish_limit: `${INSTAGRAM_LIMITS.publishPerDayFallback} to ${INSTAGRAM_LIMITS.publishPerDayDocumentedMax} posts per account in 24 hours, set by Meta`,
          },
          x: {
            text_max_weighted_chars: X_LIMITS.text.maxWeighted,
            media: `Optional. Up to ${X_LIMITS.maxImages} images, or one GIF, or one video.`,
            publish_limit: `${X_LIMITS.postsPer15Min} posts per account in 15 minutes`,
          },
        },
        notes: [
          "Times you pass without an offset are read in the user's timezone.",
          "Scheduling does not publish. A background worker publishes each post within about a minute of its time.",
          'Schedule "next_slot" needs at least one active posting slot. Add one with add_posting_slot.',
          "To bring in a file: import_media_from_url for a public link, create_upload_url to send the bytes yourself, or ask the user to add it on the Media page of the web app and then call list_media.",
        ],
        media_page_url: mediaPageUrl(),
      };
    },
  }),

  tool({
    name: "list_accounts",
    title: "List connected accounts",
    description:
      "The Instagram and X accounts the user has connected. An account with status needs_reconnect cannot publish until the user reconnects it in the web app.",
    input: z.object({}),
    readOnly: true,
    async run(_args, { supabase }) {
      return { accounts: (await getAccounts(supabase)).map(presentAccount) };
    },
  }),

  tool({
    name: "list_media",
    title: "List media library",
    description: "Images and videos in the user's media library, newest first. Use the ids in create_post.",
    input: z.object({ limit: z.number().int().min(1).max(500).optional().describe("Default 100.") }),
    readOnly: true,
    async run({ limit }, { supabase }) {
      return { media: (await getMedia(supabase, limit ?? 100)).map(presentMedia) };
    },
  }),

  tool({
    name: "import_media_from_url",
    title: "Import media from a URL",
    description: `Downloads an image or video from a public https URL into the user's media library and returns its id. Accepts JPEG, PNG, GIF, WebP, MP4 and MOV up to ${MAX_IMPORT_BYTES / 1024 / 1024} MB. Instagram only takes JPEG images.`,
    input: z.object({
      url: z.string().url().max(2000),
      filename: z.string().max(120).optional().describe("Name to show in the library. Defaults to the name in the URL."),
    }),
    async run(args, ctx) {
      try {
        return { media: presentMedia(await importMediaFromUrl(ctx, args)) };
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : "The file could not be imported.");
      }
    },
  }),

  tool({
    name: "create_upload_url",
    title: "Start a direct file upload",
    description: `Step 1 of 2 for uploading a file you hold, with no public link needed. Returns a one-time URL: send the file's raw bytes to it with HTTP PUT (for example \`curl -X PUT -H "Content-Type: image/jpeg" --data-binary @photo.jpg "<url>"\`), then call finish_upload with the upload_id. The URL works for ${UPLOAD_URL_MINUTES} minutes and takes JPEG, PNG, GIF, WebP, MP4 and MOV up to ${MAX_IMPORT_BYTES / 1024 / 1024} MB. If you cannot send HTTP requests yourself, give the user the media_page_url from the answer: files they add there show up in list_media.`,
    input: z.object({ filename: z.string().min(1).max(120).describe('The file\'s name, for example "launch-photo.jpg".') }),
    async run(args, ctx) {
      const upload = await createUploadUrl(ctx, args);
      return {
        upload_id: upload.uploadId,
        upload_url: upload.url,
        method: "PUT",
        body: "the file's raw bytes",
        expires_in_minutes: UPLOAD_URL_MINUTES,
        max_mb: MAX_IMPORT_BYTES / 1024 / 1024,
        next: "After the PUT succeeds, call finish_upload with this upload_id to get the media id.",
        media_page_url: mediaPageUrl(),
      };
    },
  }),

  tool({
    name: "finish_upload",
    title: "Finish a direct file upload",
    description:
      "Step 2 of 2. Checks the file that was sent to an upload URL and adds it to the media library. Returns the media id to use in create_post. The real file type is read from the file itself.",
    input: z.object({ upload_id: z.string().max(200).describe("The upload_id from create_upload_url.") }),
    async run(args, ctx) {
      try {
        return { media: presentMedia(await finishUpload(ctx, { uploadId: args.upload_id })) };
      } catch (e) {
        if (e instanceof UploadError) throw new ToolError(e.message);
        throw e;
      }
    },
  }),

  tool({
    name: "list_posting_slots",
    title: "List posting slots",
    description:
      'The user\'s recurring posting slots, for example 09:00 and 18:00 every day. A post saved with schedule "next_slot" takes the next free active slot. Times are wall-clock in the user\'s timezone.',
    input: z.object({}),
    readOnly: true,
    async run(_args, { supabase, user }) {
      return { timezone: user.timezone, slots: (await getSlots(supabase)).map(presentSlot) };
    },
  }),

  tool({
    name: "add_posting_slot",
    title: "Add a posting slot",
    description: `Adds a recurring time of day that "next_slot" posts fill in order. Each time of day can exist once. ${WEEKDAYS_HELP}`,
    input: z.object({
      time: z.string().max(12).describe('Time of day in the user\'s timezone, "09:00" or "6:30 PM".'),
      weekdays: weekdaysField.optional().describe(`Days the slot applies to. Defaults to every day. ${WEEKDAYS_HELP}`),
    }),
    async run(args, { supabase, user }) {
      const { data, error } = await supabase
        .from("posting_slots")
        .insert({ user_id: user.id, time_of_day: slotTime(args.time), weekdays: sortedDays(args.weekdays ?? [1, 2, 3, 4, 5, 6, 7]) })
        .select("id, time_of_day, weekdays, active")
        .single();
      if (error) {
        if (error.code === "23505") throw new ToolError("There is already a slot at that time. Change it with update_posting_slot.");
        throw new Error(error.message);
      }
      return { slot: presentSlot(data as SlotRow), timezone: user.timezone };
    },
  }),

  tool({
    name: "update_posting_slot",
    title: "Change a posting slot",
    description: "Changes a slot's time or days, or switches it off and on. Fields you leave out keep their value. Posts that already have a time keep it.",
    input: z.object({
      slot_id: uuid.describe("The id from list_posting_slots."),
      time: z.string().max(12).optional().describe('New time of day, "09:00" or "6:30 PM".'),
      weekdays: weekdaysField.optional().describe(WEEKDAYS_HELP),
      active: z.boolean().optional().describe("false keeps the slot but stops new posts from taking it."),
    }),
    async run(args, { supabase, user }) {
      const patch: Record<string, unknown> = {};
      if (args.time !== undefined) patch.time_of_day = slotTime(args.time);
      if (args.weekdays) patch.weekdays = sortedDays(args.weekdays);
      if (args.active !== undefined) patch.active = args.active;
      if (Object.keys(patch).length === 0) throw new ToolError("Give at least one of time, weekdays or active.");
      const { data, error } = await supabase.from("posting_slots").update(patch).eq("id", args.slot_id).select("id, time_of_day, weekdays, active").maybeSingle();
      if (error) {
        if (error.code === "23505") throw new ToolError("There is already a slot at that time.");
        throw new Error(error.message);
      }
      if (!data) throw new ToolError("That slot does not exist.");
      return { slot: presentSlot(data as SlotRow), timezone: user.timezone };
    },
  }),

  tool({
    name: "remove_posting_slot",
    title: "Remove a posting slot",
    description: "Deletes a posting slot. Posts that already took a time from it keep that time.",
    input: z.object({ slot_id: uuid.describe("The id from list_posting_slots.") }),
    destructive: true,
    async run(args, { supabase }) {
      const { data, error } = await supabase.from("posting_slots").delete().eq("id", args.slot_id).select("id").maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new ToolError("That slot does not exist.");
      return { removed: args.slot_id };
    },
  }),

  tool({
    name: "create_post",
    title: "Create a post",
    description:
      "Creates one post for one or more accounts, as a draft or scheduled. Captions and media are checked against each platform's rules before a post is scheduled, and the error says what to fix.",
    input: z.object({
      caption: postFields.caption,
      account_ids: postFields.account_ids,
      caption_overrides: postFields.caption_overrides.optional(),
      media_ids: postFields.media_ids.optional(),
      schedule: postFields.schedule,
      when: postFields.when.optional(),
    }),
    async run(args, ctx) {
      const saved = unwrap(
        await savePostOp(ctx, {
          caption: args.caption,
          mediaIds: args.media_ids ?? [],
          targets: overridesFor(args.account_ids, args.caption_overrides),
          schedule: scheduleFrom(args.schedule, args.when, ctx.user.timezone),
        }),
      );
      return {
        post_id: saved.id,
        status: saved.status,
        scheduled_at_utc: saved.scheduledAt,
        scheduled_at_local: local(saved.scheduledAt, ctx.user.timezone),
        timezone: ctx.user.timezone,
      };
    },
  }),

  tool({
    name: "update_post",
    title: "Update a post",
    description:
      "Changes a post that has not been published. Fields you leave out keep their current value. Passing account_ids replaces the list of accounts. A post with a published target cannot be changed.",
    input: z.object({
      post_id: uuid,
      caption: postFields.caption.optional(),
      account_ids: postFields.account_ids.optional(),
      caption_overrides: postFields.caption_overrides.optional(),
      media_ids: postFields.media_ids.optional(),
      schedule: postFields.schedule.optional(),
      when: postFields.when.optional(),
    }),
    async run(args, ctx) {
      const existing = await getPost(ctx.supabase, args.post_id);
      if (!existing) throw new ToolError("That post does not exist.");

      const accountIds = args.account_ids ?? existing.post_targets.map((t) => t.account_id);
      const currentOverrides = existing.post_targets
        .filter((t) => t.caption_override !== null && accountIds.includes(t.account_id))
        .map((t) => ({ account_id: t.account_id, caption: t.caption_override! }));

      let schedule: SaveSchedule;
      if (args.schedule) {
        schedule = scheduleFrom(args.schedule, args.when, ctx.user.timezone);
      } else {
        const current = existing.post_targets.find((t) => t.scheduled_at);
        const at = args.when ? when(args.when, ctx.user.timezone) : current ? new Date(current.scheduled_at!) : null;
        const scheduled = existing.post_targets.some((t) => t.status === "scheduled");
        schedule = scheduled && at ? { mode: "at", at } : { mode: "draft", at };
      }

      const saved = unwrap(
        await savePostOp(ctx, {
          id: existing.id,
          caption: args.caption ?? existing.caption,
          mediaIds: args.media_ids ?? existing.post_media.map((pm) => pm.media.id),
          targets: overridesFor(accountIds, args.caption_overrides ?? currentOverrides),
          schedule,
        }),
      );
      return {
        post_id: saved.id,
        status: saved.status,
        scheduled_at_utc: saved.scheduledAt,
        scheduled_at_local: local(saved.scheduledAt, ctx.user.timezone),
      };
    },
  }),

  tool({
    name: "list_posts",
    title: "List posts",
    description:
      "Posts with their per-account status, schedule, live link and last error. Filter by status or by a scheduled-time range. Use status failed or needs_review to find posts that need attention, and published for history.",
    input: z.object({
      status: z.enum(STATUSES).optional().describe("Only posts with at least one target in this status."),
      scheduled_from: z.string().max(40).optional().describe(`Start of the range, inclusive. ${WHEN_HELP}`),
      scheduled_to: z.string().max(40).optional().describe("End of the range, exclusive. Same formats."),
      limit: z.number().int().min(1).max(200).optional().describe("Default 50."),
    }),
    readOnly: true,
    async run(args, { supabase, user }) {
      const limit = args.limit ?? 50;
      const ranged = Boolean(args.scheduled_from || args.scheduled_to);
      const from = args.scheduled_from ? when(args.scheduled_from, user.timezone) : new Date(0);
      const to = args.scheduled_to ? when(args.scheduled_to, user.timezone) : new Date("9999-01-01T00:00:00Z");
      const [accounts, posts] = await Promise.all([
        getAccounts(supabase),
        ranged ? getPostsBetween(supabase, from.toISOString(), to.toISOString()) : getAllPosts(supabase, 500),
      ]);
      const wanted = args.status as TargetStatus | undefined;
      const matching = wanted ? posts.filter((p) => p.post_targets.some((t) => t.status === wanted)) : posts;
      const firstTime = (p: PostWithRelations) => Math.min(...p.post_targets.map((t) => (t.scheduled_at ? Date.parse(t.scheduled_at) : Infinity)));
      if (ranged) matching.sort((a, b) => firstTime(a) - firstTime(b));
      return {
        timezone: user.timezone,
        total: matching.length,
        returned: Math.min(limit, matching.length),
        posts: matching.slice(0, limit).map((p) => presentPost(p, accounts, user.timezone)),
      };
    },
  }),

  tool({
    name: "get_post",
    title: "Get a post",
    description: "One post with every target and its publish attempts, including the error reason of each failed attempt.",
    input: z.object({ post_id: uuid }),
    readOnly: true,
    async run({ post_id }, { supabase, user }) {
      const [post, accounts] = await Promise.all([getPost(supabase, post_id), getAccounts(supabase)]);
      if (!post) throw new ToolError("That post does not exist.");
      const targetIds = post.post_targets.map((t) => t.id);
      const attempts = targetIds.length
        ? await supabase
            .from("publish_attempts")
            .select("target_id, attempt_no, started_at, finished_at, outcome, error_kind, error_code, error_message")
            .in("target_id", targetIds)
            .order("started_at")
        : { data: [], error: null };
      if (attempts.error) throw new Error(attempts.error.message);
      return { timezone: user.timezone, post: presentPost(post, accounts, user.timezone), attempts: attempts.data ?? [] };
    },
  }),

  tool({
    name: "reschedule_post",
    title: "Reschedule a post",
    description: "Moves every target of a post that has not gone out yet to a new time. Drafts stay drafts.",
    input: z.object({ post_id: uuid, when: z.string().max(40).describe(WHEN_HELP) }),
    async run(args, ctx) {
      const moved = unwrap(await reschedulePostOp(ctx, args.post_id, when(args.when, ctx.user.timezone)));
      return {
        post_id: args.post_id,
        targets_moved: moved.changed,
        scheduled_at_utc: moved.scheduledAt,
        scheduled_at_local: local(moved.scheduledAt, ctx.user.timezone),
      };
    },
  }),

  tool({
    name: "set_post_status",
    title: "Schedule or unschedule posts",
    description:
      'Turns drafts into scheduled posts ("scheduled") or pulls scheduled posts back to drafts ("draft"). A draft needs a future time to be scheduled; drafts without one are skipped and counted.',
    input: z.object({ post_ids: z.array(uuid).min(1).max(200), status: z.enum(["draft", "scheduled"]) }),
    async run(args, ctx) {
      return unwrap(await setPostsStatusOp(ctx, args.post_ids, args.status));
    },
  }),

  tool({
    name: "duplicate_post",
    title: "Duplicate a post",
    description: "Copies a post, with its captions, media and accounts, as a new draft. Returns the new post's id.",
    input: z.object({ post_id: uuid }),
    async run(args, ctx) {
      const { ids } = unwrap(await duplicatePostsOp(ctx, [args.post_id]));
      if (!ids?.length) throw new ToolError("That post does not exist.");
      return { post_id: ids[0] };
    },
  }),

  tool({
    name: "delete_posts",
    title: "Delete posts",
    description: "Deletes posts and their schedule. This cannot be undone. A post that is being published right now cannot be deleted. Posts already live on Instagram or X stay there.",
    input: z.object({ post_ids: z.array(uuid).min(1).max(200) }),
    destructive: true,
    async run(args, ctx) {
      return unwrap(await deletePostsOp(ctx, args.post_ids));
    },
  }),

  tool({
    name: "retry_failed_target",
    title: "Retry a failed post",
    description:
      "Sends one failed target (the id from a post's targets list) back to be published now. Read its error first: a validation error needs the post fixed, and an auth error needs the user to reconnect the account.",
    input: z.object({ target_id: uuid }),
    async run(args, ctx) {
      unwrap(await retryTargetOp(ctx, args.target_id));
      return { target_id: args.target_id, status: "scheduled" };
    },
  }),
];

export const SERVER_INSTRUCTIONS =
  "Scheduler plans and publishes posts to the user's connected Instagram and X accounts. Call get_overview first for the timezone, accounts, posting slots and platform rules. Bring media in with import_media_from_url (a public link) or create_upload_url then finish_upload (a file you hold); the user can also add files on the web app's Media page. Create posts with create_post and attach media by id. Posting slots are recurring times of day: manage them with add_posting_slot, update_posting_slot and remove_posting_slot, and use schedule next_slot to fill them in order. Check results with list_posts or get_post. Scheduling does not publish at once: a worker publishes each post at its time and records the live link or the error.";

/** Registers every tool on an MCP server. `resolve` turns the request's token into a user context. */
export function registerTools(server: McpServer, resolve: (auth: AuthInfo | undefined) => Promise<AgentContext>): void {
  for (const t of TOOLS) {
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: t.input,
        annotations: {
          readOnlyHint: Boolean(t.readOnly),
          destructiveHint: Boolean(t.destructive),
          idempotentHint: Boolean(t.readOnly),
          openWorldHint: t.name === "import_media_from_url",
        },
      },
      async (args: unknown, ctx: { http?: { authInfo?: AuthInfo } }) => {
        try {
          const agent = await resolve(ctx.http?.authInfo);
          const result = await (t.run as (a: unknown, c: AgentContext) => Promise<unknown>)(args, agent);
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (e) {
          if (!(e instanceof ToolError)) console.error(JSON.stringify({ level: "error", msg: "mcp tool failed", tool: t.name, error: e instanceof Error ? e.message : String(e) }));
          const message = e instanceof ToolError ? e.message : "Something went wrong on the server. Try again.";
          return { isError: true, content: [{ type: "text" as const, text: message }] };
        }
      },
    );
  }
}
