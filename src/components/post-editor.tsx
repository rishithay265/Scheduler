"use client";

import clsx from "clsx";
import { ArrowLeft, ArrowRight, Film, Plus, Upload, X as XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition } from "react";
import { deletePosts, duplicatePosts, registerMedia, savePost, type SavePostInput } from "@/app/(app)/actions";
import { Badge, Button, Card, Input, Label, Notice, PlatformIcon, StatusBadge, Textarea, buttonClass } from "@/components/ui";
import { PLATFORM_LABEL, PLATFORMS, type Platform } from "@/lib/platforms/limits";
import { createClient } from "@/lib/supabase/client";
import type { MediaRow, PostWithRelations, SocialAccountRow } from "@/lib/types";
import { isAcceptedMedia, pool, probeFile, uploadToStorage } from "@/lib/upload";
import { countCaption, validateTarget, type Issue, type MediaInfo } from "@/lib/validation";

type Props = {
  userId: string;
  timezone: string;
  accounts: SocialAccountRow[];
  library: MediaRow[];
  urls: Record<string, string>;
  hasSlots: boolean;
  post?: PostWithRelations;
  initial?: { date: string; time: string };
};

const LOCKED = new Set(["publishing", "published", "needs_review"]);

const info = (m: MediaRow): MediaInfo => ({
  filename: m.filename,
  mimeType: m.mime_type,
  kind: m.kind,
  sizeBytes: m.size_bytes,
  width: m.width,
  height: m.height,
  durationMs: m.duration_ms,
});

export function PostEditor({ userId, timezone, accounts, library: initialLibrary, urls: initialUrls, hasSlots, post, initial }: Props) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const [pending, startTransition] = useTransition();

  const [library, setLibrary] = useState(initialLibrary);
  const [urls, setUrls] = useState(initialUrls);
  const [caption, setCaption] = useState(post?.caption ?? "");
  const [overrides, setOverrides] = useState<Record<Platform, string | null>>(() => {
    const out: Record<Platform, string | null> = { instagram: null, x: null };
    for (const t of post?.post_targets ?? []) if (t.caption_override != null) out[t.platform] = t.caption_override;
    return out;
  });
  const [mediaIds, setMediaIds] = useState<string[]>(post?.post_media.map((pm) => pm.media.id) ?? []);
  const [accountIds, setAccountIds] = useState<string[]>(post?.post_targets.map((t) => t.account_id) ?? []);
  const [mode, setMode] = useState<"at" | "slot">("at");
  const [date, setDate] = useState(initial?.date ?? "");
  const [time, setTime] = useState(initial?.time ?? "");
  const [picker, setPicker] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const targetByAccount = useMemo(() => new Map((post?.post_targets ?? []).map((t) => [t.account_id, t])), [post]);
  const mediaById = useMemo(() => new Map(library.map((m) => [m.id, m])), [library]);
  const media = mediaIds.map((id) => mediaById.get(id)).filter((m): m is MediaRow => Boolean(m));
  const selectedAccounts = accounts.filter((a) => accountIds.includes(a.id));
  const platformsInUse = PLATFORMS.filter((p) => selectedAccounts.some((a) => a.platform === p));
  const captionFor = (p: Platform) => overrides[p] ?? caption;

  const issues: { platform: Platform; issues: Issue[] }[] = platformsInUse.map((p) => ({
    platform: p,
    issues: validateTarget(p, captionFor(p), media.map(info)),
  }));
  const blocking = issues.some((g) => g.issues.some((i) => i.level === "error"));
  const allLocked = post ? post.post_targets.length > 0 && post.post_targets.every((t) => LOCKED.has(t.status)) : false;

  function toggleAccount(id: string) {
    setAccountIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function moveMedia(index: number, delta: number) {
    setMediaIds((prev) => {
      const next = [...prev];
      const j = index + delta;
      if (j < 0 || j >= next.length) return prev;
      [next[index], next[j]] = [next[j], next[index]];
      return next;
    });
  }

  async function uploadFiles(list: FileList | null) {
    if (!list?.length) return;
    setError(null);
    const files = [...list].filter(isAcceptedMedia);
    if (files.length === 0) {
      setError("Use JPG, PNG, WEBP, GIF, MP4 or MOV files.");
      return;
    }
    try {
      const supabase = createClient();
      let done = 0;
      setUploading(`Uploading 0 of ${files.length}`);
      const probedAll = await pool(files, 3, async (file) => {
        const probed = await probeFile(file);
        const storagePath = await uploadToStorage(supabase, userId, probed);
        setUploading(`Uploading ${++done} of ${files.length}`);
        return { probed, storagePath };
      });
      const res = await registerMedia(
        probedAll.map(({ probed, storagePath }) => ({
          storagePath,
          filename: probed.filename,
          mimeType: probed.mimeType,
          sizeBytes: probed.sizeBytes,
          width: probed.width,
          height: probed.height,
          durationMs: probed.durationMs,
        })),
      );
      if (!res.ok) {
        setError(res.error);
        return;
      }
      const rows = res.data.media;
      const fresh: Record<string, string> = {};
      rows.forEach((row) => {
        const match = probedAll.find((p) => p.storagePath === row.storage_path);
        if (match?.probed.previewUrl) fresh[row.id] = match.probed.previewUrl;
      });
      setLibrary((prev) => [...rows, ...prev]);
      setUrls((prev) => ({ ...prev, ...fresh }));
      setMediaIds((prev) => [...prev, ...rows.map((r) => r.id)]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed.");
    } finally {
      setUploading(null);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  function submit(kind: "draft" | "schedule") {
    setError(null);
    const schedule: SavePostInput["schedule"] =
      kind === "draft" ? { mode: "draft", date, time } : mode === "slot" ? { mode: "slot" } : { mode: "at", date, time };
    const input: SavePostInput = {
      id: post?.id,
      caption,
      mediaIds,
      targets: selectedAccounts.map((a) => ({ accountId: a.id, captionOverride: overrides[a.platform] })),
      schedule,
    };
    startTransition(async () => {
      const res = await savePost(input);
      if (!res.ok) setError(res.error);
      else router.push("/posts");
    });
  }

  function remove() {
    if (!post || !window.confirm("Delete this post?")) return;
    startTransition(async () => {
      const res = await deletePosts([post.id]);
      if (!res.ok) setError(res.error);
      else router.push("/posts");
    });
  }

  function duplicate() {
    if (!post) return;
    startTransition(async () => {
      const res = await duplicatePosts([post.id]);
      if (!res.ok) setError(res.error);
      else router.push(`/posts/${res.data.ids[0]}`);
    });
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="space-y-6">
        <Card className="p-4">
          <div className="flex items-end justify-between">
            <Label htmlFor="caption">Caption</Label>
            <div className="mb-1 flex gap-3 text-xs">
              {platformsInUse.filter((p) => overrides[p] === null).map((p) => (
                <CharCount key={p} platform={p} text={caption} />
              ))}
            </div>
          </div>
          <Textarea id="caption" rows={6} value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="Write the post" />

          <div className="mt-4 space-y-4">
            {PLATFORMS.map((p) =>
              overrides[p] === null ? (
                <button
                  key={p}
                  type="button"
                  onClick={() => setOverrides((o) => ({ ...o, [p]: caption }))}
                  className="mr-4 inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
                >
                  <Plus className="size-3" aria-hidden /> Different caption for {PLATFORM_LABEL[p]}
                </button>
              ) : (
                <div key={p}>
                  <div className="flex items-end justify-between">
                    <Label htmlFor={`caption-${p}`}>
                      <span className="inline-flex items-center gap-1.5">
                        <PlatformIcon platform={p} /> {PLATFORM_LABEL[p]} caption
                      </span>
                    </Label>
                    <div className="mb-1 flex items-center gap-3 text-xs">
                      <CharCount platform={p} text={overrides[p] ?? ""} />
                      <button type="button" className="text-muted hover:text-ink" onClick={() => setOverrides((o) => ({ ...o, [p]: null }))}>
                        Use main caption
                      </button>
                    </div>
                  </div>
                  <Textarea
                    id={`caption-${p}`}
                    rows={4}
                    value={overrides[p] ?? ""}
                    onChange={(e) => setOverrides((o) => ({ ...o, [p]: e.target.value }))}
                  />
                </div>
              ),
            )}
          </div>
        </Card>

        <Card className="p-4">
          <div className="mb-3 flex items-center justify-between">
            <p className="text-xs font-medium text-zinc-700">Media</p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => setPicker((v) => !v)}>{picker ? "Close library" : "Choose from library"}</Button>
              <input
                ref={fileInput}
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime"
                className="sr-only"
                onChange={(e) => uploadFiles(e.target.files)}
              />
              <Button size="sm" onClick={() => fileInput.current?.click()} disabled={uploading !== null}>
                <Upload className="size-3.5" aria-hidden /> {uploading ?? "Upload"}
              </Button>
            </div>
          </div>

          {media.length === 0 ? (
            <p className="text-sm text-muted">No media. Instagram needs at least one image or video.</p>
          ) : (
            <ul className="flex flex-wrap gap-3">
              {media.map((m, i) => (
                <li key={m.id} className="w-28">
                  <Thumb media={m} url={urls[m.id]} />
                  <p className="mt-1 truncate text-xs" title={m.filename}>{m.filename}</p>
                  <div className="mt-1 flex items-center gap-1">
                    <button type="button" aria-label="Move earlier" className={buttonClass("ghost", "sm")} onClick={() => moveMedia(i, -1)} disabled={i === 0}>
                      <ArrowLeft className="size-3.5" aria-hidden />
                    </button>
                    <button type="button" aria-label="Move later" className={buttonClass("ghost", "sm")} onClick={() => moveMedia(i, 1)} disabled={i === media.length - 1}>
                      <ArrowRight className="size-3.5" aria-hidden />
                    </button>
                    <button type="button" aria-label={`Remove ${m.filename}`} className={buttonClass("ghost", "sm")} onClick={() => setMediaIds((prev) => prev.filter((id) => id !== m.id))}>
                      <XIcon className="size-3.5" aria-hidden />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {picker ? (
            <div className="mt-4 border-t border-line pt-4">
              {library.length === 0 ? (
                <p className="text-sm text-muted">Your library is empty. Upload a file.</p>
              ) : (
                <ul className="grid max-h-80 grid-cols-3 gap-2 overflow-y-auto sm:grid-cols-5">
                  {library.map((m) => {
                    const on = mediaIds.includes(m.id);
                    return (
                      <li key={m.id}>
                        <button
                          type="button"
                          aria-pressed={on}
                          onClick={() => setMediaIds((prev) => (on ? prev.filter((id) => id !== m.id) : [...prev, m.id]))}
                          className={clsx("block w-full overflow-hidden rounded-md border text-left", on ? "border-accent ring-2 ring-accent/30" : "border-line")}
                        >
                          <Thumb media={m} url={urls[m.id]} />
                          <span className="block truncate px-1.5 py-1 text-xs">{m.filename}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}
        </Card>
      </div>

      <div className="space-y-6">
        <Card className="p-4">
          <p className="mb-2 text-xs font-medium text-zinc-700">Post to</p>
          {accounts.length === 0 ? (
            <p className="text-sm text-muted">
              No accounts connected. <Link href="/accounts" className="font-medium text-accent hover:underline">Connect one</Link>.
            </p>
          ) : (
            <ul className="space-y-2">
              {accounts.map((a) => {
                const target = targetByAccount.get(a.id);
                const locked = target ? LOCKED.has(target.status) : false;
                return (
                  <li key={a.id}>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={accountIds.includes(a.id)} disabled={locked} onChange={() => toggleAccount(a.id)} className="size-4" />
                      <PlatformIcon platform={a.platform} />
                      <span className="min-w-0 flex-1 truncate">@{a.username}</span>
                      {a.is_mock ? <Badge tone="warn">Mock</Badge> : null}
                      {a.status !== "active" ? <Badge tone="bad">Reconnect</Badge> : null}
                      {target ? <StatusBadge status={target.status} /> : null}
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card className="p-4">
          <p className="mb-2 text-xs font-medium text-zinc-700">When</p>
          <div className="space-y-3">
            <label className="flex items-center gap-2">
              <input type="radio" name="mode" checked={mode === "at"} onChange={() => setMode("at")} />
              At an exact time
            </label>
            {mode === "at" ? (
              <div className="grid grid-cols-2 gap-2 pl-6">
                <div>
                  <Label htmlFor="date">Date</Label>
                  <Input id="date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="time">Time</Label>
                  <Input id="time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
                </div>
                <p className="col-span-2 text-xs text-muted">Times are in {timezone}.</p>
              </div>
            ) : null}
            <label className={clsx("flex items-center gap-2", !hasSlots && "text-muted")}>
              <input type="radio" name="mode" checked={mode === "slot"} onChange={() => setMode("slot")} disabled={!hasSlots} />
              Next free posting slot
            </label>
            {!hasSlots ? (
              <p className="pl-6 text-xs text-muted">
                No slots yet. <Link href="/settings" className="font-medium text-accent hover:underline">Add them in Settings</Link>.
              </p>
            ) : null}
          </div>
        </Card>

        {issues.some((g) => g.issues.length > 0) ? (
          <Card className="p-4">
            <p className="mb-2 text-xs font-medium text-zinc-700">Checks</p>
            <ul className="space-y-2">
              {issues.flatMap((g) =>
                g.issues.map((issue, i) => (
                  <li key={`${g.platform}-${i}`} className="flex gap-2 text-xs">
                    <PlatformIcon platform={g.platform} className="mt-0.5 shrink-0" />
                    <span className={issue.level === "error" ? "text-red-700" : "text-amber-800"}>{issue.message}</span>
                  </li>
                )),
              )}
            </ul>
          </Card>
        ) : null}

        {error ? <Notice tone="error">{error}</Notice> : null}
        {allLocked ? <Notice>This post has gone out. Duplicate it to post it again.</Notice> : null}

        <div className="flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => submit("schedule")} disabled={pending || blocking || allLocked || selectedAccounts.length === 0}>
            {pending ? "Saving…" : "Schedule"}
          </Button>
          <Button onClick={() => submit("draft")} disabled={pending || allLocked}>Save draft</Button>
          {post ? (
            <>
              <Button onClick={duplicate} disabled={pending}>Duplicate</Button>
              <Button variant="danger" onClick={remove} disabled={pending}>Delete</Button>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function CharCount({ platform, text }: { platform: Platform; text: string }) {
  const c = countCaption(platform, text);
  return (
    <span className={clsx("inline-flex items-center gap-1 tabular-nums", c.over ? "font-medium text-red-700" : "text-muted")} aria-live="polite">
      <PlatformIcon platform={platform} className="size-3" />
      {c.used}/{c.max}
    </span>
  );
}

export function Thumb({ media, url, className }: { media: Pick<MediaRow, "kind" | "filename">; url?: string | null; className?: string }) {
  return (
    <div className={clsx("flex aspect-square items-center justify-center overflow-hidden rounded-md bg-zinc-100 text-zinc-400", className)}>
      {media.kind !== "video" && url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : (
        <Film className="size-6" aria-hidden />
      )}
    </div>
  );
}
