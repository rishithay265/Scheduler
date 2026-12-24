import type { Metadata } from "next";
import { PostEditor } from "@/components/post-editor";
import { PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getAccounts, getMedia, getSlots, signMediaUrls } from "@/lib/data";
import { parseDate } from "@/lib/time";

export const metadata: Metadata = { title: "New post" };

export default async function NewPostPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  const { supabase, user } = await requireUser();
  const { date } = await searchParams;
  const [accounts, library, slots] = await Promise.all([getAccounts(supabase), getMedia(supabase, 200), getSlots(supabase)]);
  const urls = await signMediaUrls(supabase, library.filter((m) => m.kind !== "video"));
  return (
    <>
      <PageHeader title="New post" />
      <PostEditor
        userId={user.id}
        timezone={user.timezone}
        accounts={accounts}
        library={library}
        urls={urls}
        hasSlots={slots.some((s) => s.active)}
        initial={date && parseDate(date) ? { date, time: "09:00" } : undefined}
      />
    </>
  );
}
