"use client";

import { Film, Trash2, Upload } from "lucide-react";
import { useRef, useState, useTransition } from "react";
import { deleteMedia, registerMedia } from "@/app/(app)/actions";
import { Button, EmptyState, Notice } from "@/components/ui";
import { MAX_BULK_FILES } from "@/lib/platforms/limits";
import { createClient } from "@/lib/supabase/client";
import type { MediaRow } from "@/lib/types";
import { formatBytes, isAcceptedMedia, pool, probeFile, uploadToStorage } from "@/lib/upload";

type Props = { userId: string; media: MediaRow[]; urls: Record<string, string> };

export function MediaLibrary({ userId, media, urls }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  async function upload(list: FileList | null) {
    if (!list || list.length === 0) return;
    setError(null);
    const files = [...list];
    const rejected = files.filter((f) => !isAcceptedMedia(f));
    const accepted = files.filter(isAcceptedMedia).slice(0, MAX_BULK_FILES);
    if (accepted.length === 0) {
      setError("None of those files are images or videos the app can use (JPG, PNG, WEBP, GIF, MP4, MOV).");
      return;
    }
    try {
      const supabase = createClient();
      let done = 0;
      setProgress(`Uploading 0 of ${accepted.length}`);
      const items = await pool(accepted, 3, async (file) => {
        const probed = await probeFile(file);
        const storagePath = await uploadToStorage(supabase, userId, probed);
        done++;
        setProgress(`Uploading ${done} of ${accepted.length}`);
        return {
          storagePath,
          filename: probed.filename,
          mimeType: probed.mimeType,
          sizeBytes: probed.sizeBytes,
          width: probed.width,
          height: probed.height,
          durationMs: probed.durationMs,
        };
      });
      const res = await registerMedia(items);
      if (!res.ok) setError(res.error);
      else if (rejected.length > 0) setError(`Skipped ${rejected.length} unsupported file${rejected.length > 1 ? "s" : ""}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed.");
    } finally {
      setProgress(null);
      if (input.current) input.current.value = "";
    }
  }

  function remove() {
    setError(null);
    startTransition(async () => {
      const res = await deleteMedia([...selected]);
      if (!res.ok) setError(res.error);
      else setSelected(new Set());
    });
  }

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime"
          className="sr-only"
          id="media-upload"
          onChange={(e) => upload(e.target.files)}
        />
        <Button variant="primary" onClick={() => input.current?.click()} disabled={progress !== null}>
          <Upload className="size-4" aria-hidden />
          {progress ?? "Upload files"}
        </Button>
        {selected.size > 0 ? (
          <Button variant="danger" onClick={remove} disabled={pending}>
            <Trash2 className="size-4" aria-hidden />
            Delete {selected.size}
          </Button>
        ) : null}
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}

      {media.length === 0 ? (
        <EmptyState title="No media yet">Upload images or videos here, or drop them on the Bulk upload page.</EmptyState>
      ) : (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
          {media.map((m) => (
            <li key={m.id}>
              <label className="block cursor-pointer overflow-hidden rounded-lg border border-line bg-white has-checked:border-accent has-checked:ring-2 has-checked:ring-accent/30">
                <div className="relative aspect-square bg-zinc-100">
                  {m.kind === "video" ? (
                    <div className="flex h-full items-center justify-center text-zinc-400">
                      <Film className="size-8" aria-hidden />
                    </div>
                  ) : urls[m.id] ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={urls[m.id]} alt="" loading="lazy" className="h-full w-full object-cover" />
                  ) : null}
                  <input
                    type="checkbox"
                    checked={selected.has(m.id)}
                    onChange={() => toggle(m.id)}
                    aria-label={`Select ${m.filename}`}
                    className="absolute top-2 left-2 size-4"
                  />
                </div>
                <div className="px-2 py-1.5">
                  <p className="truncate text-xs font-medium" title={m.filename}>{m.filename}</p>
                  <p className="text-xs text-muted">
                    {formatBytes(m.size_bytes)}
                    {m.width && m.height ? ` · ${m.width}×${m.height}` : ""}
                    {m.duration_ms ? ` · ${Math.round(m.duration_ms / 1000)}s` : ""}
                  </p>
                </div>
              </label>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
