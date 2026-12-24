// Every number here comes from docs/platform-limits.md, which links the
// official page it was read from. Change both together.

const MB = 1024 * 1024;

export type Platform = "instagram" | "x";
export const PLATFORMS: Platform[] = ["instagram", "x"];

export const PLATFORM_LABEL: Record<Platform, string> = {
  instagram: "Instagram",
  x: "X",
};

export const INSTAGRAM_LIMITS = {
  // The permissions the app needs from the login configuration. The
  // configuration may grant more; these two are checked at connect.
  scopes: ["instagram_basic", "instagram_content_publish"],
  caption: { maxChars: 2200, maxHashtags: 30, maxMentions: 20 },
  image: {
    mimeTypes: ["image/jpeg"],
    maxBytes: 8 * MB,
    minAspect: 4 / 5,
    maxAspect: 1.91,
    minWidth: 320,
    maxWidth: 1440,
  },
  reel: {
    mimeTypes: ["video/mp4", "video/quicktime"],
    maxBytes: 300 * MB,
    minDurationMs: 3_000,
    maxDurationMs: 15 * 60_000,
    maxWidth: 1920,
  },
  carousel: { maxItems: 20 },
  // The docs give 100 and 50. The worker asks Meta for the live figure and
  // falls back to the lower one.
  publishPerDayFallback: 50,
  publishPerDayDocumentedMax: 100,
  containersPerDay: 400,
  usageWindowMs: 24 * 60 * 60_000,
  // Seconds after container creation at which to read status_code, then
  // once a minute, stopping at five minutes.
  containerPollScheduleSec: [0, 5, 15, 30, 60, 120, 180, 240, 300],
  // Only for a login configuration set to 60-day tokens. The default
  // configuration issues tokens that never expire and are never renewed.
  tokenMinAgeForRefreshMs: 24 * 60 * 60_000,
  tokenRefreshBeforeExpiryMs: 15 * 24 * 60 * 60_000,
} as const;

export const X_LIMITS = {
  scopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
  text: { maxWeighted: 280, urlWeight: 23, maxCashtags: 1 },
  image: {
    mimeTypes: ["image/jpeg", "image/png", "image/webp"],
    maxBytes: 5 * MB,
  },
  gif: { mimeTypes: ["image/gif"], maxBytes: 15 * MB },
  video: {
    mimeTypes: ["video/mp4", "video/quicktime"],
    maxBytes: 512 * MB,
    minDurationMs: 500,
    maxDurationMs: 20 * 60_000,
    minDimension: 32,
    maxWidth: 1280,
    maxHeight: 1024,
    minAspect: 1 / 3,
    maxAspect: 3,
  },
  // The create-post schema allows 4. Other pages say 20.
  maxImages: 4,
  postsPer15Min: 100,
  postsPer3Hours: 300,
  appPostsPer24Hours: 10_000,
  chunkBytes: 4 * MB,
  accessTokenRefreshBeforeExpiryMs: 10 * 60_000,
  keepAliveRefreshMs: 7 * 24 * 60 * 60_000,
  pricingUsd: { post: 0.015, postWithUrl: 0.2 },
} as const;

export type MediaKind = "image" | "video" | "gif";

export function mediaKindFromMime(mime: string): MediaKind | null {
  const m = mime.toLowerCase();
  if (m === "image/gif") return "gif";
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  return null;
}

/** What the upload box accepts at all. Per-platform rules come later. */
export const ACCEPTED_UPLOAD_MIME = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/quicktime",
];

export const MAX_BULK_FILES = 100;
export const MAX_CSV_ROWS = 500;
