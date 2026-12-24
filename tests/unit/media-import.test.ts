import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { downloadPublicFile, importFilename, importMediaFromUrl } from "@/lib/mcp/media-import";

const jpeg = new Uint8Array(readFileSync(path.resolve(import.meta.dirname, "../../public/sample/sample-1.jpg")));
const publicDns = async (host: string) => (host === "internal.example.com" ? ["10.0.0.9"] : ["93.184.216.34"]);

function routes(table: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push(url);
    expect(init?.redirect).toBe("manual");
    const make = table[url];
    if (!make) throw new Error(`unexpected fetch ${url}`);
    return make();
  };
  return { fetch, calls };
}

describe("downloadPublicFile", () => {
  it("downloads a file", async () => {
    const { fetch } = routes({ "https://cdn.example.com/a.jpg": () => new Response(jpeg) });
    const { bytes } = await downloadPublicFile("https://cdn.example.com/a.jpg", { fetch, resolve: publicDns });
    expect(bytes.byteLength).toBe(jpeg.byteLength);
  });

  it("follows a redirect to a public host", async () => {
    const { fetch, calls } = routes({
      "https://short.example.com/x": () => new Response(null, { status: 302, headers: { location: "https://cdn.example.com/a.jpg" } }),
      "https://cdn.example.com/a.jpg": () => new Response(jpeg),
    });
    const { finalUrl } = await downloadPublicFile("https://short.example.com/x", { fetch, resolve: publicDns });
    expect(finalUrl.toString()).toBe("https://cdn.example.com/a.jpg");
    expect(calls).toEqual(["https://short.example.com/x", "https://cdn.example.com/a.jpg"]);
  });

  it("refuses a redirect to a private host without fetching it", async () => {
    const { fetch, calls } = routes({
      "https://short.example.com/x": () => new Response(null, { status: 302, headers: { location: "https://internal.example.com/secret" } }),
    });
    await expect(downloadPublicFile("https://short.example.com/x", { fetch, resolve: publicDns })).rejects.toThrow(/not public/);
    expect(calls).toEqual(["https://short.example.com/x"]);
  });

  it("refuses a redirect down to http", async () => {
    const { fetch } = routes({
      "https://short.example.com/x": () => new Response(null, { status: 301, headers: { location: "http://cdn.example.com/a.jpg" } }),
    });
    await expect(downloadPublicFile("https://short.example.com/x", { fetch, resolve: publicDns })).rejects.toThrow(/https/);
  });

  it("stops after too many redirects", async () => {
    const loop = () => new Response(null, { status: 302, headers: { location: "https://loop.example.com/x" } });
    const { fetch, calls } = routes({ "https://loop.example.com/x": loop });
    await expect(downloadPublicFile("https://loop.example.com/x", { fetch, resolve: publicDns })).rejects.toThrow(/redirects too many/);
    expect(calls.length).toBe(4);
  });

  it("enforces the size limit from the header and from the body", async () => {
    const declared = routes({ "https://cdn.example.com/big": () => new Response("x", { headers: { "content-length": "999999" } }) });
    await expect(downloadPublicFile("https://cdn.example.com/big", { fetch: declared.fetch, resolve: publicDns, maxBytes: 1000 })).rejects.toThrow(/larger than/);
    // A server that lies about, or omits, the length is still cut off.
    const lying = routes({ "https://cdn.example.com/big": () => new Response(new Uint8Array(5000)) });
    await expect(downloadPublicFile("https://cdn.example.com/big", { fetch: lying.fetch, resolve: publicDns, maxBytes: 1000 })).rejects.toThrow(/larger than/);
  });

  it("reports an error status", async () => {
    const { fetch } = routes({ "https://cdn.example.com/missing.jpg": () => new Response("no", { status: 404 }) });
    await expect(downloadPublicFile("https://cdn.example.com/missing.jpg", { fetch, resolve: publicDns })).rejects.toThrow(/404/);
  });
});

describe("importFilename", () => {
  const url = new URL("https://cdn.example.com/photos/My%20Photo.JPG?size=large");
  it("uses the URL's name and keeps a matching extension", () => {
    expect(importFilename(undefined, url, "image/jpeg")).toBe("My_Photo.JPG");
  });
  it("fixes an extension that does not match the real type", () => {
    expect(importFilename("holiday.png", url, "image/jpeg")).toBe("holiday.jpg");
    expect(importFilename("clip", url, "video/mp4")).toBe("clip.mp4");
  });
  it("cleans path tricks out of a given name", () => {
    expect(importFilename("../../etc/passwd", url, "image/png")).toBe("etc_passwd.png");
  });
  it("makes up a name when there is none", () => {
    expect(importFilename(undefined, new URL("https://cdn.example.com/"), "image/gif")).toMatch(/^import-\d+\.gif$/);
  });
});

describe("importMediaFromUrl", () => {
  function fakeSupabase(opts: { uploadError?: string; insertError?: string } = {}) {
    const log: { uploads: { path: string; contentType: string; size: number }[]; removed: string[]; inserted: Record<string, unknown>[] } = {
      uploads: [],
      removed: [],
      inserted: [],
    };
    const supabase = {
      storage: {
        from: () => ({
          upload: async (p: string, body: Uint8Array, o: { contentType: string }) => {
            log.uploads.push({ path: p, contentType: o.contentType, size: body.byteLength });
            return { error: opts.uploadError ? { message: opts.uploadError } : null };
          },
          remove: async (paths: string[]) => {
            log.removed.push(...paths);
            return { error: null };
          },
        }),
      },
      from: () => ({
        insert: (row: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              if (opts.insertError) return { data: null, error: { message: opts.insertError } };
              log.inserted.push(row);
              return { data: { id: "m1", ...row }, error: null };
            },
          }),
        }),
      }),
    };
    return { supabase: supabase as never, log };
  }

  it("stores the file in the user's folder with its real type and size", async () => {
    const { fetch } = routes({ "https://cdn.example.com/pic": () => new Response(jpeg, { headers: { "content-type": "text/html" } }) });
    const { supabase, log } = fakeSupabase();
    const media = await importMediaFromUrl({ supabase, user: { id: "user-1" } }, { url: "https://cdn.example.com/pic" }, { fetch, resolve: publicDns });
    expect(log.uploads).toHaveLength(1);
    expect(log.uploads[0].path).toMatch(/^user-1\/[0-9a-f-]{36}\/pic\.jpg$/);
    expect(log.uploads[0].contentType).toBe("image/jpeg");
    expect(media).toMatchObject({ user_id: "user-1", filename: "pic.jpg", mime_type: "image/jpeg", kind: "image", width: 1080, height: 1080, size_bytes: jpeg.byteLength });
  });

  it("refuses a file that is not an image or video and stores nothing", async () => {
    const { fetch } = routes({ "https://cdn.example.com/page.jpg": () => new Response("<html>hello there, not a jpeg</html>", { headers: { "content-type": "image/jpeg" } }) });
    const { supabase, log } = fakeSupabase();
    await expect(importMediaFromUrl({ supabase, user: { id: "user-1" } }, { url: "https://cdn.example.com/page.jpg" }, { fetch, resolve: publicDns })).rejects.toThrow(/not a JPEG/);
    expect(log.uploads).toHaveLength(0);
  });

  it("removes the stored file when the library row cannot be saved", async () => {
    const { fetch } = routes({ "https://cdn.example.com/pic.jpg": () => new Response(jpeg) });
    const { supabase, log } = fakeSupabase({ insertError: "row violates policy" });
    await expect(importMediaFromUrl({ supabase, user: { id: "user-1" } }, { url: "https://cdn.example.com/pic.jpg" }, { fetch, resolve: publicDns })).rejects.toThrow(/policy/);
    expect(log.removed).toEqual([log.uploads[0].path]);
  });
});
