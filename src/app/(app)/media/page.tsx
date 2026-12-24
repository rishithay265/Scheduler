import type { Metadata } from "next";
import { MediaLibrary } from "@/components/media-library";
import { PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getMedia, signMediaUrls } from "@/lib/data";

export const metadata: Metadata = { title: "Media" };

export default async function MediaPage() {
  const { supabase, user } = await requireUser();
  const media = await getMedia(supabase);
  const urls = await signMediaUrls(supabase, media.filter((m) => m.kind !== "video"));
  return (
    <>
      <PageHeader title="Media" description="Every file you have uploaded. A file used by a post cannot be deleted until it is removed from the post." />
      <MediaLibrary userId={user.id} media={media} urls={urls} />
    </>
  );
}
