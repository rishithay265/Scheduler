"use client";

import { X as XIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { createBulkPosts, registerMedia } from "@/app/(app)/actions";
import { Dropzone } from "@/components/dropzone";
import { Thumb } from "@/components/post-editor";
import { Badge, Button, Card, Input, Notice, PlatformIcon } from "@/components/ui";
import { MAX_BULK_FILES } from "@/lib/platforms/limits";
import { createClient } from "@/lib/supabase/client";
import type { SocialAccountRow } from "@/lib/types";
import { formatBytes, isAcceptedMedia, pool, probeFile, uploadToStorage, type ProbedFile } from "@/lib/upload";
import { validateTarget } from "@/lib/validation";

type Props = { userId: string; accounts: SocialAccountRow[]; hasSlots: boolean };
type Row = ProbedFile & { caption: string };

export function BulkFiles({ userId, accounts, hasSlots }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [mode, setMode] = useState<"draft" | "slots">("draft");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const selected = accounts.filter((a) => accountIds.includes(a.id));

  async function addFiles(files: File[]) {
    setError(null);
    setDone(null);
    const accepted = files.filter(isAcceptedMedia);
    const skipped = files.length - accepted.length;
    const room = MAX_BULK_FILES - rows.length;
    const taking = accepted.slice(0, Math.max(0, room));
    const probed = await pool(taking, 4, probeFile);
    setRows((prev) => {
      const keys = new Set(prev.map((r) => r.key));
      return [...prev, ...probed.filter((p) => !keys.has(p.key)).map((p) => ({ ...p, caption: "" }))];
    });
    const parts = [];
    if (skipped > 0) parts.push(`${skipped} file${skipped > 1 ? "s" : ""} skipped: not JPG, PNG, WEBP, GIF, MP4 or MOV.`);
    if (accepted.length > room) parts.push(`Only ${MAX_BULK_FILES} files fit in one batch. ${accepted.length - room} left out.`);
    setNote(parts.length ? parts.join(" ") : null);
  }

  const issuesFor = (row: Row) =>
    selected.flatMap((a) => validateTarget(a.platform, row.caption, [row]).map((i) => ({ ...i, platform: a.platform })));
  const uniqueIssues = (row: Row) => {
    const seen = new Set<string>();
    return issuesFor(row).filter((i) => (seen.has(i.platform + i.message) ? false : (seen.add(i.platform + i.message), true)));
  };
  const hasBlocking = mode === "slots" && rows.some((r) => issuesFor(r).some((i) => i.level === "error"));

  async function create() {
    setError(null);
    try {
      const supabase = createClient();
      let n = 0;
      setProgress(`Uploading 0 of ${rows.length}`);
      const paths = await pool(rows, 3, async (row) => {
        const path = await uploadToStorage(supabase, userId, row);
        setProgress(`Uploading ${++n} of ${rows.length}`);
        return path;
      });
      setProgress("Saving posts");
      const registered = await registerMedia(
        rows.map((row, i) => ({
          storagePath: paths[i],
          filename: row.filename,
          mimeType: row.mimeType,
          sizeBytes: row.sizeBytes,
          width: row.width,
          height: row.height,
          durationMs: row.durationMs,
        })),
      );
      if (!registered.ok) throw new Error(registered.error);
      const byPath = new Map(registered.data.media.map((m) => [m.storage_path, m.id]));
      const res = await createBulkPosts({
        items: rows.map((row, i) => ({ mediaId: byPath.get(paths[i])!, caption: row.caption })),
        accountIds,
        mode,
      });
      if (!res.ok) throw new Error(`${res.error} The files are in your media library.`);
      setDone(res.data.created);
      setRows([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setProgress(null);
    }
  }

  return (
    <div className="space-y-4">
      <Dropzone
        onFiles={addFiles}
        accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime"
        title="Drop up to 100 images or videos"
        hint="Each file becomes one post. JPG, PNG, WEBP, GIF, MP4, MOV."
        disabled={progress !== null}
      />
      {note ? <Notice tone="warn">{note}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {done !== null ? (
        <Notice tone="success">
          Created {done} post{done === 1 ? "" : "s"}. <Link href="/posts" className="font-medium underline">See them in Posts</Link>.
        </Notice>
      ) : null}

      {rows.length > 0 ? (
        <>
          <Card className="grid gap-4 p-4 sm:grid-cols-2">
            <div>
              <p className="mb-2 text-xs font-medium text-zinc-700">Post to</p>
              {accounts.length === 0 ? (
                <p className="text-sm text-muted">No accounts connected yet. The posts will be drafts with no account.</p>
              ) : (
                <ul className="space-y-1.5">
                  {accounts.map((a) => (
                    <li key={a.id}>
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          className="size-4"
                          checked={accountIds.includes(a.id)}
                          onChange={() => setAccountIds((p) => (p.includes(a.id) ? p.filter((x) => x !== a.id) : [...p, a.id]))}
                        />
                        <PlatformIcon platform={a.platform} /> @{a.username}
                        {a.is_mock ? <Badge tone="warn">Mock</Badge> : null}
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <p className="mb-2 text-xs font-medium text-zinc-700">Schedule</p>
              <label className="flex items-center gap-2">
                <input type="radio" name="bulk-mode" checked={mode === "draft"} onChange={() => setMode("draft")} />
                Save as drafts, I will set times later
              </label>
              <label className="mt-1.5 flex items-center gap-2">
                <input type="radio" name="bulk-mode" checked={mode === "slots"} onChange={() => setMode("slots")} disabled={!hasSlots} />
                Fill my posting slots in this order
              </label>
              {!hasSlots ? (
                <p className="mt-1 pl-6 text-xs text-muted">
                  No slots yet. <Link href="/settings" className="font-medium text-accent hover:underline">Add them in Settings</Link>.
                </p>
              ) : null}
            </div>
          </Card>

          <Card className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-xs text-muted">
                <tr>
                  <th className="w-10 px-3 py-2 font-medium">#</th>
                  <th className="px-3 py-2 font-medium">File</th>
                  <th className="px-3 py-2 font-medium">Caption</th>
                  <th className="px-3 py-2 font-medium">Checks</th>
                  <th className="w-10 px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((row, i) => {
                  const issues = uniqueIssues(row);
                  return (
                    <tr key={row.key} className="align-top">
                      <td className="px-3 py-2 text-muted tabular-nums">{i + 1}</td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <Thumb media={row} url={row.previewUrl} className="w-10 shrink-0" />
                          <div className="min-w-0">
                            <p className="max-w-40 truncate font-medium" title={row.filename}>{row.filename}</p>
                            <p className="text-xs text-muted">
                              {formatBytes(row.sizeBytes)}
                              {row.width && row.height ? ` · ${row.width}×${row.height}` : ""}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="min-w-56 px-3 py-2">
                        <Input
                          aria-label={`Caption for ${row.filename}`}
                          value={row.caption}
                          placeholder="Caption"
                          onChange={(e) => setRows((prev) => prev.map((r) => (r.key === row.key ? { ...r, caption: e.target.value } : r)))}
                        />
                      </td>
                      <td className="px-3 py-2 text-xs">
                        {selected.length === 0 ? (
                          <span className="text-muted">Pick accounts to check</span>
                        ) : issues.length === 0 ? (
                          <span className="text-emerald-700">OK</span>
                        ) : (
                          <ul className="space-y-1">
                            {issues.map((issue, k) => (
                              <li key={k} className={issue.level === "error" ? "text-red-700" : "text-amber-800"}>{issue.message}</li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          aria-label={`Remove ${row.filename}`}
                          className="text-zinc-400 hover:text-ink"
                          onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
                        >
                          <XIcon className="size-4" aria-hidden />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Card>

          <div className="flex items-center gap-3">
            <Button
              variant="primary"
              onClick={create}
              disabled={progress !== null || hasBlocking || (mode === "slots" && selected.length === 0)}
            >
              {progress ?? `Create ${rows.length} post${rows.length === 1 ? "" : "s"}`}
            </Button>
            {hasBlocking ? <p className="text-xs text-red-700">Fix the errors above, or save as drafts.</p> : null}
            {mode === "slots" && selected.length === 0 ? <p className="text-xs text-muted">Pick at least one account.</p> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
