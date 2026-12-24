import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Slot } from "./slots";
import {
  ACCOUNT_COLUMNS,
  MEDIA_COLUMNS,
  TARGET_COLUMNS,
  type MediaRow,
  type PostWithRelations,
  type SlotRow,
  type SocialAccountRow,
} from "./types";

export const POST_SELECT = `id, user_id, caption, source, created_at, updated_at,
  post_media ( position, media ( ${MEDIA_COLUMNS} ) ),
  post_targets ( ${TARGET_COLUMNS} )`;

export async function getAccounts(supabase: SupabaseClient): Promise<SocialAccountRow[]> {
  const { data, error } = await supabase.from("social_accounts").select(ACCOUNT_COLUMNS).order("connected_at");
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as SocialAccountRow[];
}

export async function getSlots(supabase: SupabaseClient): Promise<SlotRow[]> {
  const { data, error } = await supabase
    .from("posting_slots")
    .select("id, time_of_day, weekdays, active")
    .order("time_of_day");
  if (error) throw new Error(error.message);
  return (data ?? []) as SlotRow[];
}

export const toSlot = (row: SlotRow): Slot => ({
  timeOfDay: row.time_of_day,
  weekdays: row.weekdays,
  active: row.active,
});

export function normalizePost(row: unknown): PostWithRelations {
  const post = row as PostWithRelations;
  post.post_media = [...(post.post_media ?? [])].filter((pm) => pm.media).sort((a, b) => a.position - b.position);
  post.post_targets = post.post_targets ?? [];
  return post;
}

export async function getPost(supabase: SupabaseClient, id: string): Promise<PostWithRelations | null> {
  const { data, error } = await supabase.from("posts").select(POST_SELECT).eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? normalizePost(data) : null;
}

/** Posts with at least one target scheduled inside [from, to). */
export async function getPostsBetween(supabase: SupabaseClient, from: string, to: string): Promise<PostWithRelations[]> {
  const { data: hits, error: e1 } = await supabase
    .from("post_targets")
    .select("post_id")
    .gte("scheduled_at", from)
    .lt("scheduled_at", to)
    .limit(2000);
  if (e1) throw new Error(e1.message);
  const ids = [...new Set((hits ?? []).map((h) => h.post_id as string))];
  if (ids.length === 0) return [];
  const { data, error } = await supabase.from("posts").select(POST_SELECT).in("id", ids);
  if (error) throw new Error(error.message);
  return (data ?? []).map(normalizePost);
}

export async function getAllPosts(supabase: SupabaseClient, limit = 500): Promise<PostWithRelations[]> {
  const { data, error } = await supabase
    .from("posts")
    .select(POST_SELECT)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map(normalizePost);
}

export async function getMedia(supabase: SupabaseClient, limit = 500): Promise<MediaRow[]> {
  const { data, error } = await supabase
    .from("media")
    .select(MEDIA_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as MediaRow[];
}

/** Short-lived URLs for showing private media in the browser. */
export async function signMediaUrls(supabase: SupabaseClient, media: MediaRow[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const unique = [...new Map(media.map((m) => [m.id, m])).values()];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const { data } = await supabase.storage.from("media").createSignedUrls(
      chunk.map((m) => m.storage_path),
      3600,
    );
    data?.forEach((d, idx) => {
      if (d.signedUrl) out[chunk[idx].id] = d.signedUrl;
    });
  }
  return out;
}

/** Instants already taken per account from `from` onward, for slot filling. */
export async function getOccupied(
  supabase: SupabaseClient,
  from: Date,
  excludePostIds: string[] = [],
): Promise<Map<string, Set<number>>> {
  const { data, error } = await supabase
    .from("post_targets")
    .select("account_id, post_id, scheduled_at")
    .gte("scheduled_at", from.toISOString())
    .in("status", ["draft", "scheduled", "publishing"])
    .limit(5000);
  if (error) throw new Error(error.message);
  const map = new Map<string, Set<number>>();
  for (const row of data ?? []) {
    if (!row.scheduled_at || excludePostIds.includes(row.post_id)) continue;
    if (!map.has(row.account_id)) map.set(row.account_id, new Set());
    map.get(row.account_id)!.add(Date.parse(row.scheduled_at));
  }
  return map;
}

/** Posts published per account in the last 24 hours. */
export async function getPublishCounts(supabase: SupabaseClient): Promise<Record<string, number>> {
  const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const { data } = await supabase
    .from("usage_events")
    .select("account_id")
    .eq("kind", "publish")
    .gte("occurred_at", since)
    .limit(5000);
  const usage: Record<string, number> = {};
  for (const e of data ?? []) usage[e.account_id] = (usage[e.account_id] ?? 0) + 1;
  return usage;
}
