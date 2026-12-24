import "server-only";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sniffMedia } from "../media-sniff";
import { assertPublicHttpsUrl, type Resolver } from "../net-guard";
import { mediaKindFromMime } from "../platforms/limits";
import { MEDIA_COLUMNS, type MediaRow } from "../types";

export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Downloads a public https URL into memory. Every hop is checked against
 * private address ranges, and the body is cut off at the size limit.
 */
export async function downloadPublicFile(
  rawUrl: string,
  deps: { fetch?: FetchLike; resolve?: Resolver; maxBytes?: number } = {},
): Promise<{ bytes: Uint8Array; finalUrl: URL }> {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const maxBytes = deps.maxBytes ?? MAX_IMPORT_BYTES;
  let url = await assertPublicHttpsUrl(rawUrl, deps.resolve);

  for (let hop = 0; ; hop++) {
    const res = await doFetch(url.toString(), { redirect: "manual", signal: AbortSignal.timeout(45_000) });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location || hop >= MAX_REDIRECTS) throw new Error("That URL redirects too many times.");
      url = await assertPublicHttpsUrl(new URL(location, url).toString(), deps.resolve);
      continue;
    }
    if (!res.ok) throw new Error(`The server answered ${res.status} for that URL.`);
    const declared = Number(res.headers.get("content-length"));
    if (declared > maxBytes) throw new Error(`That file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    if (!res.body) throw new Error("That URL returned nothing.");

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`That file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    return { bytes, finalUrl: url };
  }
}

/** Strips path tricks and odd characters out of a file name. May return an empty string. */
export function cleanFilename(name: string): string {
  return name.trim().normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_").replace(/^[_.]+/, "").slice(-120);
}

/** Makes a file name end in the extension that matches its real type. */
export function withExtensionFor(name: string, mimeType: string): string {
  const ext = EXTENSION[mimeType];
  const hasRightExt = new RegExp(`\\.(${ext}${ext === "jpg" ? "|jpeg" : ""})$`, "i").test(name);
  return hasRightExt ? name : `${name.replace(/\.[a-z0-9]{1,5}$/i, "")}.${ext}`;
}

export function importFilename(given: string | undefined, url: URL, mimeType: string): string {
  const name = cleanFilename(given ?? decodeURIComponent(url.pathname.split("/").pop() ?? "")) || `import-${Date.now()}`;
  return withExtensionFor(name, mimeType);
}

/** Fetches a file from a URL into the user's media library. */
export async function importMediaFromUrl(
  ctx: { supabase: SupabaseClient; user: { id: string } },
  input: { url: string; filename?: string },
  deps: { fetch?: FetchLike; resolve?: Resolver } = {},
): Promise<MediaRow> {
  const { bytes, finalUrl } = await downloadPublicFile(input.url, deps);
  const sniffed = sniffMedia(bytes);
  if (!sniffed) throw new Error("That file is not a JPEG, PNG, GIF, WebP, MP4 or MOV.");
  const filename = importFilename(input.filename, finalUrl, sniffed.mimeType);
  const path = `${ctx.user.id}/${randomUUID()}/${filename}`;

  const { error: uploadError } = await ctx.supabase.storage.from("media").upload(path, bytes, {
    contentType: sniffed.mimeType,
    cacheControl: "3600",
    upsert: false,
  });
  if (uploadError) throw new Error(`Could not store the file: ${uploadError.message}`);

  const { data, error } = await ctx.supabase
    .from("media")
    .insert({
      user_id: ctx.user.id,
      storage_path: path,
      filename,
      mime_type: sniffed.mimeType,
      kind: mediaKindFromMime(sniffed.mimeType)!,
      size_bytes: bytes.byteLength,
      width: sniffed.width,
      height: sniffed.height,
      // Reading a video's length needs a decoder. The platform checks it at publish time.
      duration_ms: null,
    })
    .select(MEDIA_COLUMNS)
    .single();
  if (error) {
    await ctx.supabase.storage.from("media").remove([path]);
    throw new Error(error.message);
  }
  return data as unknown as MediaRow;
}
