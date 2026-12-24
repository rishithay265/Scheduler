import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAccounts, getOccupied, getPost, getSlots, toSlot } from "./data";
import { fillSlots } from "./slots";
import type { MediaRow, SocialAccountRow, UserRow } from "./types";
import { hasErrors, validateTarget, type MediaInfo } from "./validation";

// Post operations shared by the web app's server actions and the MCP server.
// Both pass a Supabase client that acts as the user, so row-level security
// applies to every statement here.

export type OpContext = { supabase: SupabaseClient; user: Pick<UserRow, "id" | "timezone"> };
export type OpResult<T = null> = { ok: true; data: T } | { ok: false; error: string };

const ok = <T,>(data: T): OpResult<T> => ({ ok: true, data });
const fail = (error: string): OpResult<never> => ({ ok: false, error });

export function friendly(message: string): string {
  if (/being published right now/.test(message)) return "One of these posts is being published right now. Try again in a minute.";
  if (/published post cannot be changed/.test(message)) return "A published post cannot be changed.";
  if (/violates foreign key constraint "post_media_media_id/.test(message)) return "That file is used by a post. Remove it from the post first.";
  return message;
}

export const toMediaInfo = (m: MediaRow): MediaInfo => ({
  filename: m.filename,
  mimeType: m.mime_type,
  kind: m.kind,
  sizeBytes: m.size_bytes,
  width: m.width,
  height: m.height,
  durationMs: m.duration_ms,
});

export type SaveSchedule =
  /** Keep as a draft. `at` is an optional planned time. */
  | { mode: "draft"; at?: Date | null }
  /** Publish at this instant. */
  | { mode: "at"; at: Date }
  /** Publish at the next free posting slot. */
  | { mode: "slot" };

export type SavePostOp = {
  id?: string;
  caption: string;
  mediaIds: string[];
  targets: { accountId: string; captionOverride: string | null }[];
  schedule: SaveSchedule;
};

/** Creates a post, or replaces an existing one, with one target per account. */
export async function savePostOp(
  { supabase, user }: OpContext,
  data: SavePostOp,
): Promise<OpResult<{ id: string; scheduledAt: string | null; status: "draft" | "scheduled" }>> {
  const [accounts, existing] = await Promise.all([
    getAccounts(supabase),
    data.id ? getPost(supabase, data.id) : Promise.resolve(null),
  ]);
  if (data.id && !existing) return fail("That post no longer exists.");

  const chosen: { account: SocialAccountRow; captionOverride: string | null }[] = [];
  for (const t of data.targets) {
    const account = accounts.find((a) => a.id === t.accountId);
    if (!account) return fail("One of the selected accounts is no longer connected.");
    if (chosen.some((c) => c.account.id === account.id)) return fail(`@${account.username} is selected twice.`);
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
  } else if (data.schedule.at) {
    if (Number.isNaN(data.schedule.at.getTime())) return fail("That time could not be read.");
    if (scheduling && data.schedule.at.getTime() <= now.getTime()) return fail("That time is in the past.");
    scheduledAt = data.schedule.at.toISOString();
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
  return ok({ id: (ids as string[])[0], scheduledAt, status });
}

export async function deletePostsOp({ supabase }: OpContext, ids: string[]): Promise<OpResult<{ deleted: number }>> {
  const { data, error } = await supabase.from("posts").delete().in("id", ids).select("id");
  if (error) return fail(friendly(error.message));
  return ok({ deleted: data?.length ?? 0 });
}

export async function duplicatePostsOp({ supabase }: OpContext, ids: string[]): Promise<OpResult<{ ids: string[] }>> {
  const { data, error } = await supabase.rpc("duplicate_posts", { post_ids: ids });
  if (error) return fail(friendly(error.message));
  return ok({ ids: data as string[] });
}

/** Turns drafts into scheduled posts, or pulls scheduled posts back to drafts. */
export async function setPostsStatusOp(
  { supabase }: OpContext,
  ids: string[],
  status: "draft" | "scheduled",
): Promise<OpResult<{ changed: number; skipped: number }>> {
  const from = status === "scheduled" ? "draft" : "scheduled";
  let query = supabase.from("post_targets").update({ status }).in("post_id", ids).eq("status", from);
  if (status === "scheduled") query = query.gt("scheduled_at", new Date().toISOString());
  const { data, error } = await query.select("id");
  if (error) return fail(friendly(error.message));

  const { count } = await supabase
    .from("post_targets")
    .select("id", { count: "exact", head: true })
    .in("post_id", ids)
    .eq("status", from);
  return ok({ changed: data?.length ?? 0, skipped: count ?? 0 });
}

/** Moves every target of a post that has not gone out yet to a new instant. */
export async function reschedulePostOp(
  { supabase, user }: OpContext,
  postId: string,
  at: Date,
): Promise<OpResult<{ changed: number; scheduledAt: string }>> {
  if (Number.isNaN(at.getTime())) return fail("That time could not be read.");
  if (at.getTime() <= Date.now()) return fail("That time is in the past.");
  const { data, error } = await supabase
    .from("post_targets")
    .update({ scheduled_at: at.toISOString(), timezone: user.timezone })
    .eq("post_id", postId)
    .in("status", ["draft", "scheduled"])
    .select("id");
  if (error) return fail(friendly(error.message));
  if (!data?.length) return fail("That post has nothing left to move. It has already gone out, or it does not exist.");
  return ok({ changed: data.length, scheduledAt: at.toISOString() });
}

/** Sends a failed target back to the worker to try again now. */
export async function retryTargetOp({ supabase }: OpContext, targetId: string): Promise<OpResult> {
  const { data, error } = await supabase
    .from("post_targets")
    .update({ status: "scheduled", scheduled_at: new Date().toISOString() })
    .eq("id", targetId)
    .eq("status", "failed")
    .select("id");
  if (error) return fail(friendly(error.message));
  if (!data?.length) return fail("That post is not in a failed state any more.");
  return ok(null);
}
