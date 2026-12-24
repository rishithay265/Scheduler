import { describe, expect, it } from "vitest";
import { countCaption, hasErrors, validateCaption, validateMedia, type MediaInfo } from "@/lib/validation";

const MB = 1024 * 1024;
const jpg = (over: Partial<MediaInfo> = {}): MediaInfo => ({
  filename: "a.jpg", mimeType: "image/jpeg", kind: "image", sizeBytes: 1 * MB, width: 1080, height: 1080, durationMs: null, ...over,
});
const mp4 = (over: Partial<MediaInfo> = {}): MediaInfo => ({
  filename: "v.mp4", mimeType: "video/mp4", kind: "video", sizeBytes: 20 * MB, width: 720, height: 1280, durationMs: 15_000, ...over,
});
const errors = (issues: { level: string; message: string }[]) => issues.filter((i) => i.level === "error").map((i) => i.message);
const warnings = (issues: { level: string; message: string }[]) => issues.filter((i) => i.level === "warning").map((i) => i.message);

describe("X character count", () => {
  it("counts the way X does", () => {
    expect(countCaption("x", "hello").used).toBe(5);
    expect(countCaption("x", "👍").used).toBe(2);
    expect(countCaption("x", "日本語").used).toBe(6);
    // Any URL counts 23.
    expect(countCaption("x", "see https://example.com/a/very/long/path/that/goes/on/and/on").used).toBe(4 + 23);
    expect(countCaption("x", "a".repeat(280)).over).toBe(false);
    expect(countCaption("x", "a".repeat(281)).over).toBe(true);
  });

  it("flags over-length, empty, cashtags and links", () => {
    expect(errors(validateCaption("x", "a".repeat(281), false))).toHaveLength(1);
    expect(errors(validateCaption("x", "  ", false))).toEqual(["An X post needs text or media"]);
    expect(errors(validateCaption("x", "", true))).toEqual([]);
    expect(errors(validateCaption("x", "$AAPL and $TSLA", false))[0]).toMatch(/cashtag/);
    expect(errors(validateCaption("x", "$AAPL only", false))).toEqual([]);
    const link = validateCaption("x", "read https://example.com", false);
    expect(errors(link)).toEqual([]);
    expect(warnings(link)[0]).toMatch(/\$0\.20/);
  });
});

describe("Instagram caption", () => {
  it("enforces 2,200 characters, 30 hashtags and 20 mentions", () => {
    expect(countCaption("instagram", "a".repeat(2200)).over).toBe(false);
    expect(errors(validateCaption("instagram", "a".repeat(2201), true))).toHaveLength(1);
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `#tag${i}`).join(" ");
    expect(errors(validateCaption("instagram", tags(30), true))).toEqual([]);
    expect(errors(validateCaption("instagram", tags(31), true))[0]).toMatch(/30 hashtags/);
    const ats = (n: number) => Array.from({ length: n }, (_, i) => `@user${i}`).join(" ");
    expect(errors(validateCaption("instagram", ats(20), true))).toEqual([]);
    expect(errors(validateCaption("instagram", ats(21), true))[0]).toMatch(/20 mentions/);
    // An email address is not a mention.
    expect(errors(validateCaption("instagram", "mail me@example.com", true))).toEqual([]);
  });
});

describe("Instagram media", () => {
  it("requires media", () => {
    expect(errors(validateMedia("instagram", []))).toEqual(["Instagram needs an image or a video"]);
  });
  it("takes JPEG only", () => {
    expect(hasErrors(validateMedia("instagram", [jpg()]))).toBe(false);
    expect(errors(validateMedia("instagram", [jpg({ filename: "a.png", mimeType: "image/png" })]))[0]).toMatch(/JPEG/);
    expect(errors(validateMedia("instagram", [jpg({ filename: "a.webp", mimeType: "image/webp" })]))[0]).toMatch(/JPEG/);
    expect(errors(validateMedia("instagram", [{ ...jpg(), filename: "a.gif", mimeType: "image/gif", kind: "gif" }]))[0]).toMatch(/GIF/);
  });
  it("checks size and aspect ratio", () => {
    expect(errors(validateMedia("instagram", [jpg({ sizeBytes: 9 * MB })]))[0]).toMatch(/8\.0 MB/);
    expect(hasErrors(validateMedia("instagram", [jpg({ width: 1080, height: 1350 })]))).toBe(false); // 4:5
    expect(hasErrors(validateMedia("instagram", [jpg({ width: 1080, height: 566 })]))).toBe(false); // 1.91:1
    expect(errors(validateMedia("instagram", [jpg({ width: 1080, height: 1920 })]))[0]).toMatch(/aspect ratio/); // 9:16 photo
    expect(errors(validateMedia("instagram", [jpg({ width: 2000, height: 800 })]))[0]).toMatch(/aspect ratio/);
    expect(warnings(validateMedia("instagram", [jpg({ width: null, height: null })]))[0]).toMatch(/dimensions unknown/);
  });
  it("checks video length and size", () => {
    expect(hasErrors(validateMedia("instagram", [mp4()]))).toBe(false);
    expect(errors(validateMedia("instagram", [mp4({ durationMs: 2_000 })]))[0]).toMatch(/3 seconds/);
    expect(errors(validateMedia("instagram", [mp4({ durationMs: 16 * 60_000 })]))[0]).toMatch(/15 minutes/);
    expect(errors(validateMedia("instagram", [mp4({ sizeBytes: 301 * MB })]))[0]).toMatch(/300\.0 MB/);
    expect(errors(validateMedia("instagram", [mp4({ mimeType: "video/webm" })]))[0]).toMatch(/MP4 or MOV/);
  });
  it("caps a carousel at 20", () => {
    expect(hasErrors(validateMedia("instagram", Array.from({ length: 20 }, () => jpg())))).toBe(false);
    expect(errors(validateMedia("instagram", Array.from({ length: 21 }, () => jpg())))[0]).toMatch(/20 items/);
  });
});

describe("X media", () => {
  it("allows no media", () => {
    expect(validateMedia("x", [])).toEqual([]);
  });
  it("takes JPG, PNG and WEBP up to 5 MB", () => {
    expect(hasErrors(validateMedia("x", [jpg({ mimeType: "image/png" })]))).toBe(false);
    expect(errors(validateMedia("x", [jpg({ sizeBytes: 6 * MB })]))[0]).toMatch(/5\.0 MB/);
    expect(errors(validateMedia("x", [jpg({ mimeType: "image/heic" })]))[0]).toMatch(/JPG, PNG or WEBP/);
  });
  it("takes 4 photos, or one GIF, or one video", () => {
    expect(hasErrors(validateMedia("x", [jpg(), jpg(), jpg(), jpg()]))).toBe(false);
    expect(errors(validateMedia("x", [jpg(), jpg(), jpg(), jpg(), jpg()]))[0]).toMatch(/4 photos/);
    expect(errors(validateMedia("x", [jpg(), mp4()]))[0]).toMatch(/not a mix/);
    expect(errors(validateMedia("x", [mp4(), mp4()]))).toContain("An X post takes one video");
  });
  it("checks video", () => {
    expect(hasErrors(validateMedia("x", [mp4()]))).toBe(false);
    expect(errors(validateMedia("x", [mp4({ sizeBytes: 513 * MB })]))[0]).toMatch(/512\.0 MB/);
    expect(errors(validateMedia("x", [mp4({ durationMs: 300 })]))[0]).toMatch(/half a second/);
    expect(warnings(validateMedia("x", [mp4({ durationMs: 21 * 60_000 })]))[0]).toMatch(/Premium/);
    expect(errors(validateMedia("x", [mp4({ width: 400, height: 1600 })]))[0]).toMatch(/1:3 and 3:1/);
  });
});
