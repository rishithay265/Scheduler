import type { Metadata } from "next";
import { HistoryTable, type HistoryRow } from "@/components/history-table";
import { PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getAccounts } from "@/lib/data";
import { TARGET_COLUMNS, type PostTargetRow, type PublishAttemptRow } from "@/lib/types";

export const metadata: Metadata = { title: "History" };

export default async function HistoryPage() {
  const { supabase, user } = await requireUser();
  const accounts = await getAccounts(supabase);
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  // Everything the worker has touched: finished, in flight, or waiting on a retry.
  const { data: targetRows, error } = await supabase
    .from("post_targets")
    .select(`${TARGET_COLUMNS}, posts ( caption )`)
    .or("status.in.(published,failed,needs_review,publishing),attempt_count.gt.0,last_error_message.not.is.null")
    .order("updated_at", { ascending: false })
    .limit(300);
  if (error) throw new Error(error.message);
  const targets = (targetRows ?? []) as unknown as (PostTargetRow & { posts: { caption: string } | null })[];

  const attemptsByTarget = new Map<string, PublishAttemptRow[]>();
  if (targets.length > 0) {
    const { data: attempts } = await supabase
      .from("publish_attempts")
      .select("id, target_id, attempt_no, started_at, finished_at, outcome, error_kind, error_code, error_message")
      .in("target_id", targets.map((t) => t.id))
      .order("started_at", { ascending: true })
      .limit(3000);
    for (const a of (attempts ?? []) as PublishAttemptRow[]) {
      if (!attemptsByTarget.has(a.target_id)) attemptsByTarget.set(a.target_id, []);
      attemptsByTarget.get(a.target_id)!.push(a);
    }
  }

  const rows: HistoryRow[] = targets.map((t) => {
    const account = accountById.get(t.account_id);
    return {
      id: t.id,
      postId: t.post_id,
      platform: t.platform,
      username: account?.username ?? "removed",
      status: t.status,
      caption: (t.caption_override ?? t.posts?.caption ?? "").slice(0, 200),
      scheduledAt: t.scheduled_at,
      publishedAt: t.published_at,
      url: t.platform_post_url,
      error: t.last_error_message,
      errorKind: t.error_kind,
      attemptCount: t.attempt_count,
      nextAttemptAt: t.next_attempt_at,
      attempts: attemptsByTarget.get(t.id) ?? [],
    };
  });

  return (
    <>
      <PageHeader title="History" description="What the worker did with each post: when it went out, the link to it, or why it did not." />
      <HistoryTable rows={rows} timezone={user.timezone} />
    </>
  );
}
