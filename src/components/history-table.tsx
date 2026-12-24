"use client";

import Link from "next/link";
import { Fragment, useState, useTransition } from "react";
import { resolveReview, retryTarget } from "@/app/(app)/actions";
import { Button, Card, EmptyState, Input, Notice, PlatformIcon, StatusBadge } from "@/components/ui";
import type { Platform } from "@/lib/platforms/limits";
import { formatInZone } from "@/lib/time";
import type { PublishAttemptRow, TargetStatus } from "@/lib/types";

export type HistoryRow = {
  id: string;
  postId: string;
  platform: Platform;
  username: string;
  status: TargetStatus;
  caption: string;
  scheduledAt: string | null;
  publishedAt: string | null;
  url: string | null;
  error: string | null;
  errorKind: string | null;
  attemptCount: number;
  nextAttemptAt: string | null;
  attempts: PublishAttemptRow[];
};

const OUTCOME: Record<string, string> = {
  published: "Published",
  retry: "Temporary error, will retry",
  failed: "Failed",
  needs_review: "Result unknown",
  deferred: "Waited for a platform limit",
  interrupted: "Worker stopped before publishing",
};

export function HistoryTable({ rows, timezone }: { rows: HistoryRow[]; timezone: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const [links, setLinks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const fmt = (iso: string) => formatInZone(iso, timezone, "d LLL yyyy, HH:mm:ss");

  function act(fn: () => Promise<{ ok: true; data: null } | { ok: false; error: string }>) {
    setError(null);
    startTransition(async () => {
      const res = await fn();
      if (!res.ok) setError(res.error);
    });
  }

  if (rows.length === 0) {
    return <EmptyState title="Nothing has gone out yet">Published, failed and in-flight posts show up here with their links and errors.</EmptyState>;
  }

  return (
    <div className="space-y-3">
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Card className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line text-xs text-muted">
            <tr>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Account</th>
              <th className="px-3 py-2 font-medium">Post</th>
              <th className="px-3 py-2 font-medium">Set for ({timezone})</th>
              <th className="px-3 py-2 font-medium">Result</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((row) => (
              <Fragment key={row.id}>
                <tr className="align-top">
                  <td className="px-3 py-2.5"><StatusBadge status={row.status} /></td>
                  <td className="px-3 py-2.5">
                    <span className="flex items-center gap-1.5 whitespace-nowrap">
                      <PlatformIcon platform={row.platform} /> @{row.username}
                    </span>
                  </td>
                  <td className="max-w-xs px-3 py-2.5">
                    <Link href={`/posts/${row.postId}`} className="line-clamp-2 break-words hover:underline">
                      {row.caption || "(no caption)"}
                    </Link>
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">{row.scheduledAt ? fmt(row.scheduledAt) : ""}</td>
                  <td className="min-w-56 px-3 py-2.5 text-xs">
                    {row.status === "published" ? (
                      <>
                        {row.publishedAt ? <p className="tabular-nums">Went out {fmt(row.publishedAt)}</p> : null}
                        {row.url ? (
                          <a href={row.url} target="_blank" rel="noreferrer" className="font-medium text-accent hover:underline">
                            Open the live post
                          </a>
                        ) : (
                          <p className="text-muted">No link recorded.</p>
                        )}
                      </>
                    ) : null}
                    {row.status === "failed" || row.status === "needs_review" ? (
                      <p className={row.status === "failed" ? "text-red-700" : "text-orange-800"}>{row.error ?? "No reason recorded."}</p>
                    ) : null}
                    {row.status === "scheduled" && row.error ? (
                      <p className="text-amber-800">
                        {row.error}
                        {row.nextAttemptAt ? ` Next try ${fmt(row.nextAttemptAt)}.` : ""}
                      </p>
                    ) : null}
                    {row.status === "publishing" ? <p className="text-muted">The worker is on it.</p> : null}

                    {row.status === "needs_review" ? (
                      <div className="mt-2 space-y-2 rounded-md border border-orange-200 bg-orange-50 p-2">
                        <p>
                          The publish call got no clear answer and the post could not be found or ruled out. Check the account, then say what
                          happened. Retrying when it is already live posts it twice.
                        </p>
                        <Input
                          aria-label="Link to the live post"
                          placeholder="Link to the live post (optional)"
                          value={links[row.id] ?? ""}
                          onChange={(e) => setLinks((p) => ({ ...p, [row.id]: e.target.value }))}
                          className="h-7 text-xs"
                        />
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" disabled={pending} onClick={() => act(() => resolveReview(row.id, "published", links[row.id]))}>It is live</Button>
                          <Button size="sm" disabled={pending} onClick={() => act(() => resolveReview(row.id, "retry"))}>It is not there, post it now</Button>
                          <Button size="sm" disabled={pending} onClick={() => act(() => resolveReview(row.id, "failed"))}>Mark failed</Button>
                        </div>
                      </div>
                    ) : null}
                  </td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap">
                    {row.status === "failed" ? (
                      <Button size="sm" disabled={pending} onClick={() => act(() => retryTarget(row.id))}>Retry now</Button>
                    ) : null}
                    {row.attempts.length > 0 ? (
                      <Button size="sm" variant="ghost" aria-expanded={open === row.id} onClick={() => setOpen(open === row.id ? null : row.id)}>
                        {row.attempts.length} attempt{row.attempts.length === 1 ? "" : "s"}
                      </Button>
                    ) : null}
                  </td>
                </tr>
                {open === row.id ? (
                  <tr className="bg-zinc-50">
                    <td colSpan={6} className="px-3 py-2">
                      <ol className="space-y-1 text-xs">
                        {row.attempts.map((a) => (
                          <li key={a.id} className="flex flex-wrap gap-x-3">
                            <span className="tabular-nums text-muted">#{a.attempt_no} · {fmt(a.started_at)}</span>
                            <span className="font-medium">{a.outcome ? (OUTCOME[a.outcome] ?? a.outcome) : "In progress"}</span>
                            {a.error_message ? <span className="text-zinc-700">{a.error_code ? `[${a.error_code}] ` : ""}{a.error_message}</span> : null}
                          </li>
                        ))}
                      </ol>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
