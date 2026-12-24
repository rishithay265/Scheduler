"use client";

import type { SupabaseClient } from "@supabase/supabase-js";
import { ACCEPTED_UPLOAD_MIME, mediaKindFromMime, type MediaKind } from "./platforms/limits";
import type { MediaInfo } from "./validation";

export type ProbedFile = MediaInfo & { file: File; key: string; previewUrl: string | null };

const EXT_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  mov: "video/quicktime",
};

export function mimeOf(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return EXT_MIME[ext] ?? "";
}

export function isAcceptedMedia(file: File): boolean {
  return ACCEPTED_UPLOAD_MIME.includes(mimeOf(file));
}

function probeImage(url: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function probeVideo(url: string): Promise<{ width: number; height: number; durationMs: number } | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const timer = setTimeout(() => resolve(null), 8000);
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () => {
      clearTimeout(timer);
      const ok = Number.isFinite(video.duration) && video.videoWidth > 0;
      resolve(ok ? { width: video.videoWidth, height: video.videoHeight, durationMs: Math.round(video.duration * 1000) } : null);
    };
    video.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    video.src = url;
  });
}

/** Reads dimensions and duration in the browser so validation can run before upload. */
export async function probeFile(file: File): Promise<ProbedFile> {
  const mimeType = mimeOf(file);
  const kind = (mediaKindFromMime(mimeType) ?? "image") as MediaKind;
  const url = URL.createObjectURL(file);
  let width: number | null = null;
  let height: number | null = null;
  let durationMs: number | null = null;
  if (kind === "video") {
    const v = await probeVideo(url);
    if (v) ({ width, height, durationMs } = v);
  } else {
    const i = await probeImage(url);
    if (i) ({ width, height } = i);
  }
  return {
    file,
    key: `local:${file.name}:${file.size}:${file.lastModified}`,
    filename: file.name,
    mimeType,
    kind,
    sizeBytes: file.size,
    width,
    height,
    durationMs,
    previewUrl: kind === "video" ? null : url,
  };
}

function safeName(name: string): string {
  const cleaned = name.normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_");
  return cleaned.slice(-120) || "file";
}

/** Uploads straight from the browser to the user's folder in the private bucket. */
export async function uploadToStorage(supabase: SupabaseClient, userId: string, probed: ProbedFile): Promise<string> {
  const path = `${userId}/${crypto.randomUUID()}/${safeName(probed.filename)}`;
  const { error } = await supabase.storage.from("media").upload(path, probed.file, {
    contentType: probed.mimeType,
    cacheControl: "3600",
    upsert: false,
  });
  if (error) throw new Error(`${probed.filename}: ${error.message}`);
  return path;
}

/** Runs `worker` over `items` with at most `limit` in flight. */
export async function pool<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await worker(items[i], i);
      }
    }),
  );
  return results;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
