import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sniffMedia } from "@/lib/media-sniff";

const sample = (name: string) => new Uint8Array(readFileSync(path.resolve(import.meta.dirname, "../../public/sample", name)));
const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));

describe("sniffMedia", () => {
  it("reads the type and size of real JPEG files", () => {
    expect(sniffMedia(sample("sample-1.jpg"))).toEqual({ mimeType: "image/jpeg", width: 1080, height: 1080 });
    expect(sniffMedia(sample("sample-2.jpg"))).toEqual({ mimeType: "image/jpeg", width: 1080, height: 1350 });
    expect(sniffMedia(sample("sample-3.jpg"))).toEqual({ mimeType: "image/jpeg", width: 1200, height: 675 });
  });

  it("reads a PNG header", () => {
    const png = bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, 13], "IHDR", [0, 0, 3, 32], [0, 0, 2, 88], [8, 6, 0, 0, 0]);
    expect(sniffMedia(png)).toEqual({ mimeType: "image/png", width: 800, height: 600 });
  });

  it("reads a GIF header", () => {
    expect(sniffMedia(bytes("GIF89a", [0x40, 0x01], [0xf0, 0x00], [0, 0, 0, 0]))).toEqual({ mimeType: "image/gif", width: 320, height: 240 });
  });

  it("reads the three WebP layouts", () => {
    const riff = (chunk: string, rest: number[]) => bytes("RIFF", [0, 0, 0, 0], "WEBP", chunk, rest);
    // VP8X: flags(4 after size), then 24-bit width-1 and height-1.
    expect(sniffMedia(riff("VP8X", [10, 0, 0, 0, 0, 0, 0, 0, 0xff, 0x03, 0x00, 0xff, 0x01, 0x00]))).toEqual({ mimeType: "image/webp", width: 1024, height: 512 });
    // VP8 (lossy): size, 3-byte frame tag, 3-byte start code, then 14-bit width and height.
    expect(sniffMedia(riff("VP8 ", [0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]))).toEqual({ mimeType: "image/webp", width: 640, height: 480 });
    // VP8L (lossless): size, signature byte, then 14 bits of width-1 and 14 bits of height-1.
    const w = 400 - 1;
    const h = 300 - 1;
    const bits = w | (h << 14);
    expect(sniffMedia(riff("VP8L", [0, 0, 0, 0, 0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff, 0, 0, 0, 0, 0]))).toEqual({
      mimeType: "image/webp",
      width: 400,
      height: 300,
    });
  });

  it("tells MP4 from QuickTime and leaves the size unknown", () => {
    expect(sniffMedia(bytes([0, 0, 0, 24], "ftypisom", [0, 0, 0, 0]))).toEqual({ mimeType: "video/mp4", width: null, height: null });
    expect(sniffMedia(bytes([0, 0, 0, 20], "ftypqt  ", [0, 0, 0, 0]))).toEqual({ mimeType: "video/quicktime", width: null, height: null });
  });

  it("rejects anything else, whatever it claims to be", () => {
    expect(sniffMedia(bytes("<!doctype html><html><body>not an image</body></html>"))).toBeNull();
    expect(sniffMedia(bytes("%PDF-1.7 ........"))).toBeNull();
    expect(sniffMedia(new Uint8Array(4))).toBeNull();
  });
});
