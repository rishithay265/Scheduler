"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { parseCsv, type CsvAccount, type CsvMedia, type CsvResult } from "@/lib/csv";
import { getAccounts, getMedia, getOccupied, getPost, getSlots, toSlot } from "@/lib/data";
import { ACCEPTED_UPLOAD_MIME, MAX_BULK_FILES, mediaKindFromMime } from "@/lib/platforms/limits";
import { fillSlots } from "@/lib/slots";
import { createAdminClient } from "@/lib/supabase/admin";
import { serverEnv } from "@/lib/env";
import { isValidTimezone, localToUtc, moveToLocalDate, parseDate, parseTime } from "@/lib/time";
import type { MediaRow, SocialAccountRow } from "@/lib/types";
import { hasErrors, validateTarget, type MediaInfo } from "@/lib/validation";

export type ActionResult<T = null> = { ok: true; data: T } | { ok: false; error: string };

const ok = <T,>(data: T): ActionResult<T> => ({ ok: true, data });
const fail = (error: string): ActionResult<never> => ({ ok: false, error });
const uuid = z.string().uuid();
const uuids = z.array(uuid).min(1).max(500);

function refresh() {
  revalidatePath("/", "layout");
}

function friendly(message: string): string {
  if (/being published right now/.test(message)) return "One of these posts is being published right now. Try again in a minute.";
  if (/published post cannot be changed/.test(message)) return "A published post cannot be changed.";
  if (/violates foreign key constraint "post_media_media_id/.test(message)) return "That file is used by a post. Remove it from the post first.";
  return message;
}

const toMediaInfo = (m: MediaRow): MediaInfo => ({
  filename: m.filename,
  mimeType: m.mime_type,
  kind: m.kind,
  sizeBytes: m.size_bytes,
  width: m.width,
  height: m.height,
  durationMs: m.duration_ms,
});

// ---------------------------------------------------------------------------
// posts
// ---------------------------------------------------------------------------

const savePostSchema = z.object({
  id: uuid.optional(),
  caption: z.string().max(10_000),
  mediaIds: z.array(uuid).max(20),
  targets: z.array(z.object({ accountId: uuid, captionOverride: z.string().max(10_000).nullable() })).max(50),
  schedule: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("draft"), date: z.string().optional(), time: z.string().optional() }),
    z.object({ mode: z.literal("at"), date: z.string(), time: z.string() }),
    z.object({ mode: z.literal("slot") }),
  ]),
});
export type SavePostInput = z.infer<typeof savePostSchema>;

export async function savePost(input: SavePostInput): Promise<ActionResult<{ id: string }>> {
  const parsed = savePostSchema.safeParse(input);
  if (!parsed.success) return fail("That post could not be read. Reload the page and try again.");
  const data = parsed.data;
  const { supabase, user } = await requireUser();

  const [accounts, existing] = await Promise.all([
    getAccounts(supabase),
    data.id ? getPost(supabase, data.id) : Promise.resolve(null),
  ]);
  if (data.id && !existing) return fail("That post no longer exists.");

  const chosen: { account: SocialAccountRow; captionOverride: string | null }[] = [];
  for (const t of data.targets) {
    const account = accounts.find((a) => a.id === t.accountId);
    if (!account) return fail("One of the selected accounts is no longer connected.");
    chosen.push({ account, captionOverride: t.captionOverride });
  }

  let media: MediaRow[] = [];
  if (data.mediaIds.length > 0) {
    const { data: rows, error } = await supabase.from("media").select("*").in("id", data.mediaIds);
    if (error) return fail(error.message);
    const byId = new Map((rows as MediaRow[]).map((m) => [m.id, m]));
    media = data.mediaIds.map((id) => byId.get(id)).filter((m): m is MediaRow => Boolean(m));
    if (media.length !== data.mediaIds.length) return fail("One of the selected files no longer exists.");
  }

  const scheduling = data.schedule.mode !== "draft";
  if (scheduling) {
    if (chosen.length === 0) return fail("Pick at least one account to schedule to.");
    const infos = media.map(toMediaInfo);
    for (const { account, captionOverride } of chosen) {
      const issues = validateTarget(account.platform, captionOverride ?? data.caption, infos);
      if (hasErrors(issues)) {
        return fail(`@${account.username}: ${issues.find((i) => i.level === "error")!.message}`);
      }
    }
  }

  const now = new Date();
  let scheduledAt: string | null = null;
  if (data.schedule.mode === "slot") {
    const [slots, occupied] = await Promise.all([getSlots(supabase), getOccupied(supabase, now, data.id ? [data.id] : [])]);
    const [when] = fillSlots({
      slots: slots.map(toSlot),
      timezone: user.timezone,
      now,
      occupied,
      items: [{ accountIds: chosen.map((c) => c.account.id) }],
    });
    if (!when) return fail("No free posting slot. Add slots in Settings.");
    scheduledAt = when.toISOString();
  } else if (data.schedule.date || data.schedule.time) {
    const d = parseDate(data.schedule.date ?? "");
    const t = parseTime(data.schedule.time ?? "");
    if (!d || !t) return fail("Enter both a date and a time.");
    const r = localToUtc(d, t, user.timezone);
    if (!r.ok) return fail(r.error);
    if (scheduling && r.utc.getTime() <= now.getTime()) return fail("That time is in the past.");
    scheduledAt = r.utc.toISOString();
  } else if (data.schedule.mode === "at") {
    return fail("Enter both a date and a time.");
  }

  const status = scheduling ? "scheduled" : "draft";
  const payload = [
    {
      id: data.id,
      caption: data.caption,
      source: "manual",
      media_ids: data.mediaIds,
      targets: chosen.map(({ account, captionOverride }) => ({
        account_id: account.id,
        caption_override: captionOverride,
        status,
        scheduled_at: scheduledAt,
        timezone: user.timezone,
      })),
    },
  ];
  const { data: ids, error } = await supabase.rpc("save_posts", { payload });
  if (error) return fail(friendly(error.message));
  refresh();
  return ok({ id: (ids as string[])[0] });
}

export async function deletePosts(ids: string[]): Promise<ActionResult> {
  const parsed = uuids.safeParse(ids);
  if (!parsed.success) return fail("Nothing selected.");
  const { supabase } = await requireUser();
  const { error } = await supabase.from("posts").delete().in("id", parsed.data);
  if (error) return fail(friendly(error.message));
  refresh();
  return ok(null);
}

export async function duplicatePosts(ids: string[]): Promise<ActionResult<{ ids: string[] }>> {
  const parsed = uuids.safeParse(ids);
  if (!parsed.success) return fail("Nothing selected.");
  const { supabase } = await requireUser();
  const { data, error } = await supabase.rpc("duplicate_posts", { post_ids: parsed.data });
  if (error) return fail(friendly(error.message));
  refresh();
  return ok({ ids: data as string[] });
}

/** Drag on the calendar: move a post to another day, keeping its time of day. */
export async function movePostToDate(postId: string, date: string): Promise<ActionResult> {
  if (!uuid.safeParse(postId).success) return fail("Unknown post.");
  const d = parseDate(date);
  if (!d) return fail("Unknown date.");
  const { supabase, user } = await requireUser();

  const { data: targets, error } = await supabase
    .from("post_targets")
    .select("id, status, scheduled_at")
    .eq("post_id", postId)
    .in("status", ["draft", "scheduled"]);
  if (error) return fail(error.message);
  const movable = (targets ?? []).filter((t) => t.scheduled_at);
  if (movable.length === 0) return fail("That post has already gone out, so it cannot be moved.");

  const now = Date.now();
  for (const t of movable) {
    const r = moveToLocalDate(t.scheduled_at, d, user.timezone);
    if (!r.ok) return fail(r.error);
    if (t.status === "scheduled" && r.utc.getTime() <= now) return fail("That time is in the past.");
    const { error: e } = await supabase
      .from("post_targets")
      .update({ scheduled_at: r.utc.toISOString(), timezone: user.timezone })
      .eq("id", t.id)
      .in("status", ["draft", "scheduled"]);
    if (e) return fail(friendly(e.message));
  }
  refresh();
  return ok(null);
}

/** Bulk: turn drafts into scheduled posts, or pull scheduled posts back to drafts. */
export async function setPostsStatus(ids: string[], status: "draft" | "scheduled"): Promise<ActionResult<{ changed: number; skipped: number }>> {
  const parsed = uuids.safeParse(ids);
  if (!parsed.success) return fail("Nothing selected.");
  const { supabase } = await requireUser();

  const from = status === "scheduled" ? "draft" : "scheduled";
  let query = supabase.from("post_targets").update({ status }).in("post_id", parsed.data).eq("status", from);
  if (status === "scheduled") query = query.gt("scheduled_at", new Date().toISOString());
  const { data, error } = await query.select("id");
  if (error) return fail(friendly(error.message));

  const { count } = await supabase
    .from("post_targets")
    .select("id", { count: "exact", head: true })
    .in("post_id", parsed.data)
    .eq("status", from);
  refresh();
  return ok({ changed: data?.length ?? 0, skipped: count ?? 0 });
}

/** Bulk: give the selected posts the next free posting slots, in the order given. */
export async function fillPostsIntoSlots(ids: string[]): Promise<ActionResult<{ changed: number }>> {
  const parsed = uuids.safeParse(ids);
  if (!parsed.success) return fail("Nothing selected.");
  const { supabase, user } = await requireUser();
  const now = new Date();

  const [slots, occupied, targetsRes] = await Promise.all([
    getSlots(supabase),
    getOccupied(supabase, now, parsed.data),
    supabase.from("post_targets").select("id, post_id, account_id, status").in("post_id", parsed.data).in("status", ["draft", "scheduled"]),
  ]);
  if (targetsRes.error) return fail(targetsRes.error.message);
  if (!slots.some((s) => s.active)) return fail("You have no posting slots. Add some in Settings.");

  const byPost = new Map<string, { id: string; account_id: string }[]>();
  for (const t of targetsRes.data ?? []) {
    if (!byPost.has(t.post_id)) byPost.set(t.post_id, []);
    byPost.get(t.post_id)!.push(t);
  }
  const order = parsed.data.filter((id) => byPost.has(id));
  const times = fillSlots({
    slots: slots.map(toSlot),
    timezone: user.timezone,
    now,
    occupied,
    items: order.map((id) => ({ accountIds: byPost.get(id)!.map((t) => t.account_id) })),
  });

  let changed = 0;
  for (let i = 0; i < order.length; i++) {
    const when = times[i];
    if (!when) continue;
    const { error } = await supabase
      .from("post_targets")
      .update({ scheduled_at: when.toISOString(), status: "scheduled", timezone: user.timezone })
      .in("id", byPost.get(order[i])!.map((t) => t.id))
      .in("status", ["draft", "scheduled"]);
    if (error) return fail(friendly(error.message));
    changed++;
  }
  refresh();
  return ok({ changed });
}

/** Bulk: move the selected posts earlier or later by a number of minutes. */
export async function shiftPosts(ids: string[], minutes: number): Promise<ActionResult<{ changed: number }>> {
  const parsed = uuids.safeParse(ids);
  if (!parsed.success || !Number.isInteger(minutes) || minutes === 0 || Math.abs(minutes) > 366 * 24 * 60) {
    return fail("Pick posts and a shift.");
  }
  const { supabase } = await requireUser();
  const { data: targets, error } = await supabase
    .from("post_targets")
    .select("id, status, scheduled_at")
    .in("post_id", parsed.data)
    .in("status", ["draft", "scheduled"])
    .not("scheduled_at", "is", null);
  if (error) return fail(error.message);

  const now = Date.now();
  const moves = (targets ?? []).map((t) => ({ ...t, next: new Date(Date.parse(t.scheduled_at) + minutes * 60_000) }));
  if (moves.some((m) => m.status === "scheduled" && m.next.getTime() <= now)) {
    return fail("That would put a scheduled post in the past.");
  }
  for (const m of moves) {
    const { error: e } = await supabase
      .from("post_targets")
      .update({ scheduled_at: m.next.toISOString() })
      .eq("id", m.id)
      .in("status", ["draft", "scheduled"]);
    if (e) return fail(friendly(e.message));
  }
  refresh();
  return ok({ changed: moves.length });
}

// ---------------------------------------------------------------------------
// media
// ---------------------------------------------------------------------------

const mediaItemSchema = z.object({
  storagePath: z.string().min(3).max(600),
  filename: z.string().min(1).max(255),
  mimeType: z.string().refine((m) => ACCEPTED_UPLOAD_MIME.includes(m), "Unsupported file type"),
  sizeBytes: z.number().int().positive(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type RegisterMediaItem = z.infer<typeof mediaItemSchema>;

/** Records files the browser has already uploaded to storage. */
export async function registerMedia(items: RegisterMediaItem[]): Promise<ActionResult<{ media: MediaRow[] }>> {
  const parsed = z.array(mediaItemSchema).min(1).max(MAX_BULK_FILES).safeParse(items);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Those files could not be saved.");
  const { supabase, user } = await requireUser();

  const rows = [];
  for (const item of parsed.data) {
    if (!item.storagePath.startsWith(`${user.id}/`) || item.storagePath.includes("..")) {
      return fail("Upload path does not belong to you.");
    }
    rows.push({
      user_id: user.id,
      storage_path: item.storagePath,
      filename: item.filename,
      mime_type: item.mimeType,
      kind: mediaKindFromMime(item.mimeType)!,
      size_bytes: item.sizeBytes,
      width: item.width,
      height: item.height,
      duration_ms: item.durationMs,
    });
  }
  const { data, error } = await supabase.from("media").insert(rows).select("*");
  if (error) return fail(error.message);
  refresh();
  return ok({ media: data as MediaRow[] });
}

export async function deleteMedia(ids: string[]): Promise<ActionResult> {
  const parsed = uuids.safeParse(ids);
  if (!parsed.success) return fail("Nothing selected.");
  const { supabase } = await requireUser();
  const { data: rows, error: e1 } = await supabase.from("media").select("id, storage_path").in("id", parsed.data);
  if (e1) return fail(e1.message);
  const { error } = await supabase.from("media").delete().in("id", parsed.data);
  if (error) return fail(friendly(error.message));
  const paths = (rows ?? []).map((r) => r.storage_path as string);
  if (paths.length > 0) await supabase.storage.from("media").remove(paths);
  refresh();
  return ok(null);
}

// ---------------------------------------------------------------------------
// bulk upload and CSV import
// ---------------------------------------------------------------------------

const bulkSchema = z.object({
  items: z.array(z.object({ mediaId: uuid, caption: z.string().max(10_000) })).min(1).max(MAX_BULK_FILES),
  accountIds: z.array(uuid).max(50),
  mode: z.enum(["draft", "slots"]),
});

/** One post per uploaded file, as drafts or dropped into posting slots. */
export async function createBulkPosts(input: z.infer<typeof bulkSchema>): Promise<ActionResult<{ created: number }>> {
  const parsed = bulkSchema.safeParse(input);
  if (!parsed.success) return fail("Those posts could not be read.");
  const { items, accountIds, mode } = parsed.data;
  const { supabase, user } = await requireUser();
  const now = new Date();

  const accounts = (await getAccounts(supabase)).filter((a) => accountIds.includes(a.id));
  if (accounts.length !== accountIds.length) return fail("One of the selected accounts is no longer connected.");
  if (mode === "slots" && accounts.length === 0) return fail("Pick at least one account to schedule to.");

  const { data: mediaRows, error: mediaError } = await supabase.from("media").select("*").in("id", items.map((i) => i.mediaId));
  if (mediaError) return fail(mediaError.message);
  const mediaById = new Map((mediaRows as MediaRow[]).map((m) => [m.id, m]));

  let times: (Date | null)[] = [];
  if (mode === "slots") {
    for (const item of items) {
      const m = mediaById.get(item.mediaId);
      if (!m) return fail("One of the files no longer exists.");
      for (const a of accounts) {
        const issues = validateTarget(a.platform, item.caption, [toMediaInfo(m)]);
        if (hasErrors(issues)) return fail(`${m.filename} for @${a.username}: ${issues.find((i) => i.level === "error")!.message}`);
      }
    }
    const [slots, occupied] = await Promise.all([getSlots(supabase), getOccupied(supabase, now)]);
    if (!slots.some((s) => s.active)) return fail("You have no posting slots. Add some in Settings.");
    times = fillSlots({
      slots: slots.map(toSlot),
      timezone: user.timezone,
      now,
      occupied,
      items: items.map(() => ({ accountIds })),
    });
    if (times.some((t) => !t)) return fail("Not enough free posting slots in the next year.");
  }

  const batch = crypto.randomUUID();
  const payload = items.map((item, i) => ({
    caption: item.caption,
    source: "bulk",
    import_batch_id: batch,
    media_ids: [item.mediaId],
    targets: accounts.map((a) => ({
      account_id: a.id,
      caption_override: null,
      status: mode === "slots" ? "scheduled" : "draft",
      scheduled_at: times[i]?.toISOString() ?? null,
      timezone: user.timezone,
    })),
  }));
  const { data, error } = await supabase.rpc("save_posts", { payload });
  if (error) return fail(friendly(error.message));
  refresh();
  return ok({ created: (data as string[]).length });
}

export type ImportContext = {
  timezone: string;
  accounts: CsvAccount[];
  media: CsvMedia[];
  slots: { timeOfDay: string; weekdays: number[]; active: boolean }[];
  occupied: [string, number[]][];
};

async function loadImportContext(freshMediaIds: string[] = []) {
  const { supabase, user } = await requireUser();
  const now = new Date();
  const [accounts, media, slots, occupied] = await Promise.all([
    getAccounts(supabase),
    getMedia(supabase, 2000),
    getSlots(supabase),
    getOccupied(supabase, now),
  ]);
  const csvAccounts: CsvAccount[] = accounts.map((a) => ({ id: a.id, platform: a.platform, username: a.username, status: a.status }));
  const csvMedia: CsvMedia[] = media.map((m) => ({
    ...toMediaInfo(m),
    key: m.id,
    fromThisImport: freshMediaIds.includes(m.id),
    createdAt: m.created_at,
  }));
  return { supabase, user, now, csvAccounts, csvMedia, slots: slots.map(toSlot), occupied };
}

/** What the browser needs to preview a CSV before anything is saved. */
export async function getImportContext(): Promise<ImportContext> {
  const c = await loadImportContext();
  return {
    timezone: c.user.timezone,
    accounts: c.csvAccounts,
    media: c.csvMedia,
    slots: c.slots,
    occupied: [...c.occupied].map(([k, v]) => [k, [...v]]),
  };
}

/**
 * Saves the valid rows of a CSV. The file is parsed again here, against the
 * database, so nothing from the browser's preview is trusted.
 */
export async function importCsv(input: { text: string; freshMediaIds: string[] }): Promise<
  ActionResult<{ imported: number; skipped: number; result: CsvResult }>
> {
  const parsed = z.object({ text: z.string().min(1).max(2_000_000), freshMediaIds: z.array(uuid).max(500) }).safeParse(input);
  if (!parsed.success) return fail("That file could not be read.");
  const c = await loadImportContext(parsed.data.freshMediaIds);
  const result = parseCsv(parsed.data.text, {
    accounts: c.csvAccounts,
    media: c.csvMedia,
    timezone: c.user.timezone,
    now: c.now,
    slots: c.slots,
    occupied: c.occupied,
  });
  if (result.fileErrors.length > 0) return fail(result.fileErrors[0]);

  const valid = result.rows.filter((r) => r.post);
  if (valid.length === 0) return fail("No valid rows to import.");

  const batch = crypto.randomUUID();
  const payload = valid.map((r) => ({
    caption: r.post!.caption,
    source: "csv",
    import_batch_id: batch,
    media_ids: r.post!.mediaKeys,
    targets: r.post!.targets.map((t) => ({
      account_id: t.accountId,
      caption_override: null,
      status: "scheduled",
      scheduled_at: r.post!.scheduledAt,
      timezone: c.user.timezone,
    })),
  }));
  const { error } = await c.supabase.rpc("save_posts", { payload });
  if (error) return fail(friendly(error.message));
  refresh();
  return ok({ imported: valid.length, skipped: result.rows.length - valid.length, result });
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

export async function updateSettings(input: { timezone: string; emailAlerts: boolean; alertEmail: string }): Promise<ActionResult> {
  const { supabase, user } = await requireUser();
  if (!isValidTimezone(input.timezone)) return fail("Pick a timezone from the list.");
  const alertEmail = input.alertEmail.trim();
  if (alertEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(alertEmail)) return fail("That alert email is not valid.");
  const { error } = await supabase
    .from("users")
    .update({ timezone: input.timezone, email_alerts: Boolean(input.emailAlerts), alert_email: alertEmail || null })
    .eq("id", user.id);
  if (error) return fail(error.message);
  refresh();
  return ok(null);
}

export async function addSlot(input: { time: string; weekdays: number[] }): Promise<ActionResult> {
  const { supabase, user } = await requireUser();
  const t = parseTime(input.time);
  const weekdays = [...new Set(input.weekdays)].filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort();
  if (!t) return fail("Enter a time like 09:00.");
  if (weekdays.length === 0) return fail("Pick at least one day.");
  const time = `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}:00`;
  const { error } = await supabase.from("posting_slots").insert({ user_id: user.id, time_of_day: time, weekdays });
  if (error) return fail(error.code === "23505" ? "You already have a slot at that time." : error.message);
  refresh();
  return ok(null);
}

export async function updateSlot(id: string, patch: { active?: boolean; weekdays?: number[] }): Promise<ActionResult> {
  if (!uuid.safeParse(id).success) return fail("Unknown slot.");
  const { supabase } = await requireUser();
  const update: Record<string, unknown> = {};
  if (typeof patch.active === "boolean") update.active = patch.active;
  if (patch.weekdays) {
    const weekdays = [...new Set(patch.weekdays)].filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort();
    if (weekdays.length === 0) return fail("Pick at least one day.");
    update.weekdays = weekdays;
  }
  const { error } = await supabase.from("posting_slots").update(update).eq("id", id);
  if (error) return fail(error.message);
  refresh();
  return ok(null);
}

export async function removeSlot(id: string): Promise<ActionResult> {
  if (!uuid.safeParse(id).success) return fail("Unknown slot.");
  const { supabase } = await requireUser();
  const { error } = await supabase.from("posting_slots").delete().eq("id", id);
  if (error) return fail(error.message);
  refresh();
  return ok(null);
}

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

export async function disconnectAccount(id: string): Promise<ActionResult> {
  if (!uuid.safeParse(id).success) return fail("Unknown account.");
  const { supabase } = await requireUser();
  const { error } = await supabase.from("social_accounts").delete().eq("id", id);
  if (error) return fail(friendly(error.message));
  refresh();
  return ok(null);
}

/**
 * A mock account publishes nowhere. It exists so the whole pipeline can be
 * exercised without platform keys, and it is labelled as a mock everywhere.
 */
export async function addMockAccount(platform: "instagram" | "x"): Promise<ActionResult> {
  if (!serverEnv.mockAccountsEnabled) return fail("Mock accounts are turned off. Set ENABLE_MOCK_ACCOUNTS=true.");
  if (platform !== "instagram" && platform !== "x") return fail("Unknown platform.");
  const { user } = await requireUser();
  const admin = createAdminClient();
  const suffix = Math.random().toString(36).slice(2, 7);
  const { error } = await admin.from("social_accounts").insert({
    user_id: user.id,
    platform,
    platform_user_id: `mock_${suffix}`,
    username: `mock_${platform}_${suffix}`,
    display_name: `Mock ${platform === "x" ? "X" : "Instagram"} account`,
    is_mock: true,
  });
  if (error) return fail(error.message);
  refresh();
  return ok(null);
}

// ---------------------------------------------------------------------------
// history
// ---------------------------------------------------------------------------

/** Retry a failed target now. */
export async function retryTarget(id: string): Promise<ActionResult> {
  if (!uuid.safeParse(id).success) return fail("Unknown post.");
  const { supabase } = await requireUser();
  const { data, error } = await supabase
    .from("post_targets")
    .update({ status: "scheduled", scheduled_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "failed")
    .select("id");
  if (error) return fail(friendly(error.message));
  if (!data?.length) return fail("That post is not in a failed state any more.");
  refresh();
  return ok(null);
}

/**
 * Close out a target whose publish result is unknown. The user has looked at
 * the platform and says what happened.
 */
export async function resolveReview(
  id: string,
  action: "published" | "retry" | "failed",
  url?: string,
): Promise<ActionResult> {
  if (!uuid.safeParse(id).success) return fail("Unknown post.");
  const { supabase } = await requireUser();
  let update: Record<string, unknown>;
  if (action === "published") {
    const link = url?.trim();
    if (link && !/^https:\/\/(www\.)?(x\.com|twitter\.com|instagram\.com)\//.test(link)) {
      return fail("Paste the post's link from x.com or instagram.com, or leave it empty.");
    }
    update = { status: "published", platform_post_url: link || null };
  } else if (action === "retry") {
    update = { status: "scheduled", scheduled_at: new Date().toISOString() };
  } else {
    update = { status: "failed" };
  }
  const { data, error } = await supabase.from("post_targets").update(update).eq("id", id).eq("status", "needs_review").select("id");
  if (error) return fail(friendly(error.message));
  if (!data?.length) return fail("That post is no longer waiting for review.");
  refresh();
  return ok(null);
}
