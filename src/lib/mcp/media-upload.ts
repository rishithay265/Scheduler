import "server-only";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sniffMedia } from "../media-sniff";
import { mediaKindFromMime } from "../platforms/limits";
import { MEDIA_COLUMNS, type MediaRow } from "../types";
import { cleanFilename, MAX_IMPORT_BYTES, withExtensionFor } from "./media-import";

// Direct upload for agents, in two steps. The file's bytes never pass through
// this app: the agent sends them straight to Supabase Storage with a one-time
// signed URL, then asks the app to check the file and add it to the library.

/** Signed upload URLs from Supabase Storage stay valid this long. */
export const UPLOAD_URL_MINUTES = 120;

const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[\w.\-]{1,120}$/;

type Ctx = { supabase: SupabaseClient; user: { id: string } };

/** A failure the caller can fix: nothing uploaded yet, wrong kind of file, too large. */
export class UploadError extends Error {}

/** Reserves a place in the user's folder and returns a URL the file can be PUT to. */
export async function createUploadUrl(ctx: Ctx, input: { filename: string }): Promise<{ uploadId: string; url: string }> {
  const name = cleanFilename(input.filename) || `upload-${Date.now()}`;
  const uploadId = `${randomUUID()}/${name}`;
  const { data, error } = await ctx.supabase.storage.from("media").createSignedUploadUrl(`${ctx.user.id}/${uploadId}`);
  if (error || !data) throw new Error(`Could not create an upload URL: ${error?.message ?? "no answer"}`);
  return { uploadId, url: data.signedUrl };
}

/**
 * Checks a file that was sent to an upload URL and adds it to the media
 * library. The real type comes from the file's bytes, not from its name or
 * the header it was sent with. Calling it again for the same upload returns
 * the same library entry.
 */
export async function finishUpload(ctx: Ctx, input: { uploadId: string }): Promise<MediaRow> {
  if (!UPLOAD_ID.test(input.uploadId)) throw new UploadError("That upload_id is not one create_upload_url returned.");
  const [folder, name] = input.uploadId.split("/");
  const bucket = ctx.supabase.storage.from("media");
  const path = `${ctx.user.id}/${input.uploadId}`;

  const known = await ctx.supabase.from("media").select(MEDIA_COLUMNS).like("storage_path", `${ctx.user.id}/${folder}/%`).maybeSingle();
  if (known.error) throw new Error(known.error.message);
  if (known.data) return known.data as unknown as MediaRow;

  const listed = await bucket.list(`${ctx.user.id}/${folder}`, { limit: 10 });
  if (listed.error) throw new Error(listed.error.message);
  const object = (listed.data ?? []).find((o) => o.name === name);
  if (!object) throw new UploadError("No file has arrived for that upload yet. Send the file's bytes to the upload URL with PUT, then call this again.");
  const size = Number((object.metadata as { size?: number } | null)?.size ?? 0);
  if (size > MAX_IMPORT_BYTES) {
    await bucket.remove([path]);
    throw new UploadError(`That file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB. It was removed.`);
  }

  const downloaded = await bucket.download(path);
  if (downloaded.error || !downloaded.data) throw new Error(`Could not read the uploaded file: ${downloaded.error?.message ?? "no data"}`);
  const bytes = new Uint8Array(await downloaded.data.arrayBuffer());
  const sniffed = sniffMedia(bytes);
  if (!sniffed) {
    await bucket.remove([path]);
    throw new UploadError("That file is not a JPEG, PNG, GIF, WebP, MP4 or MOV. It was removed.");
  }

  // Instagram fetches the stored file by URL, so its name and stored type
  // must match what it really is. Store it again when either is off.
  const filename = withExtensionFor(name, sniffed.mimeType);
  let storagePath = path;
  if (filename !== name || downloaded.data.type !== sniffed.mimeType) {
    storagePath = `${ctx.user.id}/${folder}/${filename}`;
    const options = { contentType: sniffed.mimeType, cacheControl: "3600", upsert: false };
    if (storagePath === path) await bucket.remove([path]);
    const stored = await bucket.upload(storagePath, bytes, options);
    if (stored.error) {
      if (storagePath !== path) await bucket.remove([path]);
      throw new UploadError(`The file could not be stored: ${stored.error.message}. Upload it again.`);
    }
    if (storagePath !== path) await bucket.remove([path]);
  }

  const { data, error } = await ctx.supabase
    .from("media")
    .insert({
      user_id: ctx.user.id,
      storage_path: storagePath,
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
    await bucket.remove([storagePath]);
    throw new Error(error.message);
  }
  return data as unknown as MediaRow;
}
