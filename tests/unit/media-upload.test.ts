import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createUploadUrl, finishUpload, UploadError } from "@/lib/mcp/media-upload";

const jpeg = new Uint8Array(readFileSync(path.resolve(import.meta.dirname, "../../public/sample/sample-1.jpg")));
const FOLDER = "0f8fad5b-d9cb-469f-a165-70867728950e";

type Stored = { bytes: Uint8Array; contentType: string; size?: number };

/** A storage bucket and a media table held in memory. */
function fake(files: Record<string, Stored> = {}, opts: { existing?: Record<string, unknown>; insertError?: string; uploadError?: string } = {}) {
  const log = { downloads: [] as string[], removed: [] as string[], uploads: [] as { path: string; contentType: string }[], inserted: [] as Record<string, unknown>[], signed: [] as string[] };
  const bucket = {
    createSignedUploadUrl: async (p: string) => (log.signed.push(p), { data: { signedUrl: `https://storage.example/upload/sign/media/${p}?token=abc`, token: "abc", path: p }, error: null }),
    list: async (folder: string) => ({
      data: Object.entries(files)
        .filter(([p]) => p.startsWith(`${folder}/`))
        .map(([p, f]) => ({ name: p.slice(folder.length + 1), metadata: { size: f.size ?? f.bytes.byteLength, mimetype: f.contentType } })),
      error: null,
    }),
    download: async (p: string) => {
      log.downloads.push(p);
      const f = files[p];
      return f ? { data: new Blob([f.bytes as BlobPart], { type: f.contentType }), error: null } : { data: null, error: { message: "not found" } };
    },
    upload: async (p: string, bytes: Uint8Array, o: { contentType: string; upsert: boolean }) => {
      if (opts.uploadError) return { error: { message: opts.uploadError } };
      if (files[p]) return { error: { message: "The resource already exists" } };
      expect(o.upsert).toBe(false);
      files[p] = { bytes, contentType: o.contentType };
      log.uploads.push({ path: p, contentType: o.contentType });
      return { error: null };
    },
    remove: async (paths: string[]) => {
      for (const p of paths) delete files[p];
      log.removed.push(...paths);
      return { error: null };
    },
  };
  const supabase = {
    storage: { from: (name: string) => (expect(name).toBe("media"), bucket) },
    from: (table: string) => {
      expect(table).toBe("media");
      return {
        select: () => ({ like: () => ({ maybeSingle: async () => ({ data: opts.existing ?? null, error: null }) }) }),
        insert: (row: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              if (opts.insertError) return { data: null, error: { message: opts.insertError } };
              log.inserted.push(row);
              return { data: { id: "m1", ...row }, error: null };
            },
          }),
        }),
      };
    },
  };
  return { ctx: { supabase: supabase as never, user: { id: "user-1" } }, files, log };
}

describe("createUploadUrl", () => {
  it("signs a path inside the user's own folder with a cleaned name", async () => {
    const { ctx, log } = fake();
    const upload = await createUploadUrl(ctx, { filename: "../../etc/Team Photo (1).png" });
    expect(log.signed).toHaveLength(1);
    expect(log.signed[0]).toMatch(/^user-1\/[0-9a-f-]{36}\/etc_Team_Photo_1_\.png$/);
    expect(`user-1/${upload.uploadId}`).toBe(log.signed[0]);
    expect(upload.url).toContain("token=abc");
  });

  it("makes up a name when the given one has nothing usable", async () => {
    const { ctx, log } = fake();
    await createUploadUrl(ctx, { filename: "///" });
    expect(log.signed[0]).toMatch(/^user-1\/[0-9a-f-]{36}\/upload-\d+$/);
  });
});

describe("finishUpload", () => {
  it("adds an uploaded file to the library without storing it twice", async () => {
    const p = `user-1/${FOLDER}/pic.jpg`;
    const { ctx, log } = fake({ [p]: { bytes: jpeg, contentType: "image/jpeg" } });
    const media = await finishUpload(ctx, { uploadId: `${FOLDER}/pic.jpg` });
    expect(media).toMatchObject({ user_id: "user-1", storage_path: p, filename: "pic.jpg", mime_type: "image/jpeg", kind: "image", width: 1080, height: 1080, size_bytes: jpeg.byteLength });
    expect(log.uploads).toHaveLength(0);
    expect(log.removed).toHaveLength(0);
  });

  it("stores the file again under its real type when the name or header was wrong", async () => {
    const sent = `user-1/${FOLDER}/pic.png`;
    const { ctx, log, files } = fake({ [sent]: { bytes: jpeg, contentType: "application/x-www-form-urlencoded" } });
    const media = await finishUpload(ctx, { uploadId: `${FOLDER}/pic.png` });
    expect(media).toMatchObject({ storage_path: `user-1/${FOLDER}/pic.jpg`, filename: "pic.jpg", mime_type: "image/jpeg" });
    expect(log.uploads).toEqual([{ path: `user-1/${FOLDER}/pic.jpg`, contentType: "image/jpeg" }]);
    expect(Object.keys(files)).toEqual([`user-1/${FOLDER}/pic.jpg`]);
  });

  it("fixes a wrong header on a rightly named file", async () => {
    const p = `user-1/${FOLDER}/pic.jpg`;
    const { ctx, files } = fake({ [p]: { bytes: jpeg, contentType: "text/plain" } });
    const media = await finishUpload(ctx, { uploadId: `${FOLDER}/pic.jpg` });
    expect(media.storage_path).toBe(p);
    expect(files[p].contentType).toBe("image/jpeg");
  });

  it("returns the same library entry when called twice", async () => {
    const row = { id: "m9", storage_path: `user-1/${FOLDER}/pic.jpg`, filename: "pic.jpg" };
    const { ctx, log } = fake({}, { existing: row });
    expect(await finishUpload(ctx, { uploadId: `${FOLDER}/pic.jpg` })).toEqual(row);
    expect(log.downloads).toHaveLength(0);
    expect(log.inserted).toHaveLength(0);
  });

  it("says so when nothing has been uploaded yet", async () => {
    const { ctx, log } = fake();
    await expect(finishUpload(ctx, { uploadId: `${FOLDER}/pic.jpg` })).rejects.toThrow(/No file has arrived/);
    expect(log.downloads).toHaveLength(0);
  });

  it("refuses ids that point outside the upload's folder", async () => {
    const { ctx, log } = fake({ "user-2/secret/pic.jpg": { bytes: jpeg, contentType: "image/jpeg" } });
    for (const id of ["../user-2/secret/pic.jpg", `${FOLDER}/../../user-2/secret/pic.jpg`, "secret/pic.jpg", `${FOLDER}/a/b.jpg`, ""]) {
      await expect(finishUpload(ctx, { uploadId: id }), id).rejects.toBeInstanceOf(UploadError);
    }
    expect(log.downloads).toHaveLength(0);
    expect(log.removed).toHaveLength(0);
  });

  it("removes a file that is too large without reading it", async () => {
    const p = `user-1/${FOLDER}/big.mp4`;
    const { ctx, log } = fake({ [p]: { bytes: jpeg, contentType: "video/mp4", size: 51 * 1024 * 1024 } });
    await expect(finishUpload(ctx, { uploadId: `${FOLDER}/big.mp4` })).rejects.toThrow(/larger than 50 MB/);
    expect(log.downloads).toHaveLength(0);
    expect(log.removed).toEqual([p]);
  });

  it("removes a file that is not an image or video", async () => {
    const p = `user-1/${FOLDER}/page.jpg`;
    const { ctx, log } = fake({ [p]: { bytes: new TextEncoder().encode("<html>hello there, not a jpeg</html>"), contentType: "image/jpeg" } });
    await expect(finishUpload(ctx, { uploadId: `${FOLDER}/page.jpg` })).rejects.toThrow(/not a JPEG/);
    expect(log.removed).toEqual([p]);
    expect(log.inserted).toHaveLength(0);
  });

  it("removes the stored file when the library row cannot be saved", async () => {
    const p = `user-1/${FOLDER}/pic.jpg`;
    const { ctx, log } = fake({ [p]: { bytes: jpeg, contentType: "image/jpeg" } }, { insertError: "row violates policy" });
    await expect(finishUpload(ctx, { uploadId: `${FOLDER}/pic.jpg` })).rejects.toThrow(/policy/);
    expect(log.removed).toEqual([p]);
  });
});
