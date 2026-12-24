import { createClient } from "@supabase/supabase-js";
import { PublishError, type FetchLike } from "../src/lib/platforms/errors";
import type { MediaStore } from "./types";

const BUCKET = "media";

/** Media from the private Supabase Storage bucket, through short-lived signed URLs. */
export function createSupabaseMediaStore(supabaseUrl: string, serviceKey: string, fetchImpl: FetchLike = fetch): MediaStore {
  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const cache = new Map<string, { url: string; expires: number }>();

  async function signedUrl(storagePath: string, expiresSec: number): Promise<string> {
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(storagePath, expiresSec);
    if (error || !data?.signedUrl) {
      const missing = /not found/i.test(error?.message ?? "");
      throw new PublishError(missing ? "validation" : "transient", missing ? "A media file for this post is no longer in storage" : `Could not get a media link from storage: ${error?.message ?? "no link returned"}`, {
        code: missing ? "media_missing" : "storage_error",
      });
    }
    return data.signedUrl;
  }

  async function urlForRead(storagePath: string): Promise<string> {
    const hit = cache.get(storagePath);
    if (hit && hit.expires > Date.now()) return hit.url;
    const url = await signedUrl(storagePath, 3600);
    cache.set(storagePath, { url, expires: Date.now() + 50 * 60_000 });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return url;
  }

  return {
    signedUrl,
    async readRange(storagePath, start, end) {
      const url = await urlForRead(storagePath);
      let res: Response;
      try {
        res = await fetchImpl(url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal: AbortSignal.timeout(120_000) });
      } catch (e) {
        throw new PublishError("transient", "Could not download a media file from storage", { code: "storage_error", cause: e });
      }
      if (res.status === 404 || res.status === 400) throw new PublishError("validation", "A media file for this post is no longer in storage", { code: "media_missing" });
      if (!res.ok) throw new PublishError("transient", `Storage returned ${res.status} for a media file`, { code: "storage_error" });
      const bytes = new Uint8Array(await res.arrayBuffer());
      // A 200 means the range was ignored and the whole file came back.
      const out = res.status === 206 ? bytes : bytes.subarray(start, end);
      if (out.byteLength !== end - start) throw new PublishError("transient", "Storage returned a media file of the wrong size", { code: "storage_error" });
      return out;
    },
  };
}

