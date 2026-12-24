import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PostEditor } from "@/components/post-editor";
import { PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getAccounts, getMedia, getPost, getSlots, signMediaUrls } from "@/lib/data";
import { utcToLocalInputs } from "@/lib/time";

export const metadata: Metadata = { title: "Edit post" };

export default async function EditPostPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const { supabase, user } = await requireUser();
  const [post, accounts, library, slots] = await Promise.all([
    getPost(supabase, id),
    getAccounts(supabase),
    getMedia(supabase, 200),
    getSlots(supabase),
  ]);
  if (!post) notFound();

  // The post's own media may be older than the 200 newest library files.
  const known = new Set(library.map((m) => m.id));
  const all = [...post.post_media.map((pm) => pm.media).filter((m) => !known.has(m.id)), ...library];
  const urls = await signMediaUrls(supabase, all.filter((m) => m.kind !== "video"));
  const when = post.post_targets.find((t) => t.scheduled_at)?.scheduled_at;

  return (
    <>
      <PageHeader title="Edit post" />
      <PostEditor
        userId={user.id}
        timezone={user.timezone}
        accounts={accounts}
        library={all}
        urls={urls}
        hasSlots={slots.some((s) => s.active)}
        post={post}
        initial={when ? utcToLocalInputs(when, user.timezone) : undefined}
      />
    </>
  );
}
