import type { Metadata } from "next";
import Link from "next/link";
import { PostsTable } from "@/components/posts-table";
import { PageHeader, buttonClass } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getAccounts, getAllPosts, signMediaUrls } from "@/lib/data";

export const metadata: Metadata = { title: "Posts" };

export default async function PostsPage() {
  const { supabase, user } = await requireUser();
  const [posts, accounts] = await Promise.all([getAllPosts(supabase), getAccounts(supabase)]);
  const firstMedia = posts.map((p) => p.post_media[0]?.media).filter((m) => m && m.kind !== "video");
  const urls = await signMediaUrls(supabase, firstMedia as NonNullable<(typeof firstMedia)[number]>[]);
  return (
    <>
      <PageHeader
        title="Posts"
        description="Every post, soonest first. Select rows for bulk actions."
        actions={
          <>
            <Link href="/calendar" className={buttonClass("secondary", "sm")}>Calendar view</Link>
            <Link href="/posts/new" className={buttonClass("primary", "sm")}>New post</Link>
          </>
        }
      />
      <PostsTable posts={posts} accounts={accounts} urls={urls} timezone={user.timezone} />
    </>
  );
}
