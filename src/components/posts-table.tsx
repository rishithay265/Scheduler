"use client";

import Link from "next/link";
import { useMemo, useState, useTransition } from "react";
import { deletePosts, duplicatePosts, fillPostsIntoSlots, setPostsStatus, shiftPosts } from "@/app/(app)/actions";
import { Thumb } from "@/components/post-editor";
import { Button, Card, EmptyState, Input, Notice, PlatformIcon, Select, StatusBadge, buttonClass } from "@/components/ui";
import { PLATFORM_LABEL, type Platform } from "@/lib/platforms/limits";
import { formatInZone } from "@/lib/time";
import { STATUS_LABEL, type PostWithRelations, type SocialAccountRow, type TargetStatus } from "@/lib/types";

type Props = {
  posts: PostWithRelations[];
  accounts: SocialAccountRow[];
  urls: Record<string, string>;
  timezone: string;
};

const SHIFTS: [string, number][] = [
  ["1 hour later", 60],
  ["1 hour earlier", -60],
  ["1 day later", 1440],
  ["1 day earlier", -1440],
  ["1 week later", 10080],
];

export function PostsTable({ posts, accounts, urls, timezone }: Props) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [status, setStatus] = useState<TargetStatus | "all">("all");
  const [platform, setPlatform] = useState<Platform | "all">("all");
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const whenOf = (p: PostWithRelations) => {
    const times = p.post_targets.map((t) => t.scheduled_at).filter((t): t is string => Boolean(t)).sort();
    return times[0] ?? null;
  };

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return posts
      .filter((p) => status === "all" || p.post_targets.some((t) => t.status === status) || (status === "draft" && p.post_targets.length === 0))
      .filter((p) => platform === "all" || p.post_targets.some((t) => t.platform === platform))
      .filter((p) => !q || p.caption.toLowerCase().includes(q) || p.post_targets.some((t) => t.caption_override?.toLowerCase().includes(q)))
      .map((p) => ({ post: p, when: whenOf(p) }))
      .sort((a, b) => {
        if (a.when && b.when) return a.when.localeCompare(b.when);
        if (a.when) return -1;
        if (b.when) return 1;
        return b.post.created_at.localeCompare(a.post.created_at);
      });
  }, [posts, status, platform, query]);

  const visibleIds = rows.map((r) => r.post.id);
  const selectedVisible = visibleIds.filter((id) => selected.has(id));
  const allSelected = visibleIds.length > 0 && selectedVisible.length === visibleIds.length;

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(visibleIds));
  }
  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function run(label: string, fn: (ids: string[]) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>, after?: (data: unknown) => string) {
    // Keep the on-screen order: slot filling hands out times in this order.
    const ids = selectedVisible;
    if (ids.length === 0) return;
    setMessage(null);
    startTransition(async () => {
      const res = await fn(ids);
      if (!res.ok) setMessage({ tone: "error", text: res.error });
      else {
        setMessage({ tone: "success", text: after ? after(res.data) : label });
        setSelected(new Set());
      }
    });
  }

  if (posts.length === 0) {
    return (
      <EmptyState title="No posts yet">
        <Link href="/posts/new" className="font-medium text-accent hover:underline">Write one</Link> or{" "}
        <Link href="/upload" className="font-medium text-accent hover:underline">bulk upload a batch</Link>.
      </EmptyState>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Search captions"
          placeholder="Search captions"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="w-56"
        />
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value as TargetStatus | "all")} className="w-40">
          <option value="all">All statuses</option>
          {(Object.keys(STATUS_LABEL) as TargetStatus[]).map((s) => (
            <option key={s} value={s}>{STATUS_LABEL[s]}</option>
          ))}
        </Select>
        <Select aria-label="Platform" value={platform} onChange={(e) => setPlatform(e.target.value as Platform | "all")} className="w-40">
          <option value="all">All platforms</option>
          <option value="instagram">Instagram</option>
          <option value="x">X</option>
        </Select>
        <span className="text-xs text-muted">{rows.length} of {posts.length}</span>
      </div>

      {selectedVisible.length > 0 ? (
        <div className="sticky top-2 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-white p-2 shadow-sm">
          <span className="px-1 text-xs font-medium">{selectedVisible.length} selected</span>
          <Button
            size="sm"
            disabled={pending}
            onClick={() =>
              run("", (ids) => setPostsStatus(ids, "scheduled"), (d) => {
                const { changed, skipped } = d as { changed: number; skipped: number };
                return `Scheduled ${changed} target${changed === 1 ? "" : "s"}${skipped ? `. ${skipped} left as drafts: no time set, or the time has passed` : ""}.`;
              })
            }
          >
            Schedule drafts
          </Button>
          <Button size="sm" disabled={pending} onClick={() => run("Moved to drafts.", (ids) => setPostsStatus(ids, "draft"))}>
            Move to drafts
          </Button>
          <Button
            size="sm"
            disabled={pending}
            onClick={() => run("", fillPostsIntoSlots, (d) => `Put ${(d as { changed: number }).changed} posts into posting slots.`)}
          >
            Fill posting slots
          </Button>
          <Select
            aria-label="Shift times"
            className="h-7 w-36 text-xs"
            value=""
            disabled={pending}
            onChange={(e) => {
              const minutes = Number(e.target.value);
              if (minutes) run("Times shifted.", (ids) => shiftPosts(ids, minutes));
            }}
          >
            <option value="">Shift times…</option>
            {SHIFTS.map(([label, minutes]) => (
              <option key={minutes} value={minutes}>{label}</option>
            ))}
          </Select>
          <Button size="sm" disabled={pending} onClick={() => run("Duplicated as drafts.", duplicatePosts)}>Duplicate</Button>
          <Button
            size="sm"
            variant="danger"
            disabled={pending}
            onClick={() => {
              if (window.confirm(`Delete ${selectedVisible.length} post${selectedVisible.length === 1 ? "" : "s"}?`)) run("Deleted.", deletePosts);
            }}
          >
            Delete
          </Button>
        </div>
      ) : null}

      {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}

      <Card className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line text-xs text-muted">
            <tr>
              <th className="w-10 px-3 py-2">
                <input type="checkbox" aria-label="Select all" checked={allSelected} onChange={toggleAll} className="size-4" />
              </th>
              <th className="px-3 py-2 font-medium">When ({timezone})</th>
              <th className="px-3 py-2 font-medium">Post</th>
              <th className="px-3 py-2 font-medium">Accounts</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map(({ post, when }) => {
              const first = post.post_media[0]?.media;
              return (
                <tr key={post.id} className="align-top hover:bg-zinc-50/60">
                  <td className="px-3 py-2.5">
                    <input type="checkbox" aria-label="Select post" checked={selected.has(post.id)} onChange={() => toggle(post.id)} className="size-4" />
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">
                    {when ? formatInZone(when, timezone, "ccc d LLL yyyy, HH:mm") : <span className="text-muted">No time</span>}
                  </td>
                  <td className="px-3 py-2.5">
                    <Link href={`/posts/${post.id}`} className="flex items-start gap-2 hover:underline">
                      {first ? <Thumb media={first} url={urls[first.id]} className="w-9 shrink-0" /> : null}
                      <span className="line-clamp-2 max-w-md break-words">{post.caption || <span className="text-muted">(no caption)</span>}</span>
                    </Link>
                    {post.post_media.length > 1 ? <p className="mt-0.5 text-xs text-muted">{post.post_media.length} files</p> : null}
                  </td>
                  <td className="px-3 py-2.5">
                    {post.post_targets.length === 0 ? (
                      <span className="text-xs text-muted">No account</span>
                    ) : (
                      <ul className="space-y-1">
                        {post.post_targets.map((t) => (
                          <li key={t.id} className="flex items-center gap-1.5 text-xs">
                            <PlatformIcon platform={t.platform} />
                            <span className="max-w-32 truncate" title={PLATFORM_LABEL[t.platform]}>@{accountById.get(t.account_id)?.username ?? "removed"}</span>
                            <StatusBadge status={t.status} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <Link href={`/posts/${post.id}`} className={buttonClass("ghost", "sm")}>Edit</Link>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 ? <p className="px-4 py-8 text-center text-sm text-muted">Nothing matches those filters.</p> : null}
      </Card>
    </div>
  );
}
