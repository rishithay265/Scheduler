import twitter from "twitter-text";
import { INSTAGRAM_LIMITS, X_LIMITS, type MediaKind, type Platform } from "./platforms/limits";

export type Issue = { level: "error" | "warning"; message: string };

export type MediaInfo = {
  filename: string;
  mimeType: string;
  kind: MediaKind;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
};

export type CaptionCount = { used: number; max: number; over: boolean };

export function countCaption(platform: Platform, text: string): CaptionCount {
  if (platform === "x") {
    const used = twitter.parseTweet(text).weightedLength;
    const max = X_LIMITS.text.maxWeighted;
    return { used, max, over: used > max };
  }
  const used = text.length;
  const max = INSTAGRAM_LIMITS.caption.maxChars;
  return { used, max, over: used > max };
}

export function validateCaption(platform: Platform, text: string, hasMedia: boolean): Issue[] {
  const issues: Issue[] = [];
  const count = countCaption(platform, text);
  if (platform === "x") {
    if (text.trim().length === 0 && !hasMedia) {
      issues.push({ level: "error", message: "An X post needs text or media" });
    }
    if (count.over) {
      issues.push({ level: "error", message: `X caption is ${count.used} of ${count.max} characters` });
    }
    const cashtags = twitter.extractCashtags(text);
    if (cashtags.length > X_LIMITS.text.maxCashtags) {
      issues.push({ level: "error", message: "X rejects posts with more than one cashtag" });
    }
    if (twitter.extractUrls(text).length > 0) {
      issues.push({
        level: "warning",
        message: `X bills $${X_LIMITS.pricingUsd.postWithUrl.toFixed(2)} for a post with a link, against $${X_LIMITS.pricingUsd.post.toFixed(3)} without`,
      });
    }
    return issues;
  }

  if (count.over) {
    issues.push({ level: "error", message: `Instagram caption is ${count.used} of ${count.max} characters` });
  }
  const hashtags = text.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0;
  if (hashtags > INSTAGRAM_LIMITS.caption.maxHashtags) {
    issues.push({
      level: "error",
      message: `Instagram allows ${INSTAGRAM_LIMITS.caption.maxHashtags} hashtags, this has ${hashtags}`,
    });
  }
  const mentions = text.match(/(^|[^\w@])@[A-Za-z0-9._]+/g)?.length ?? 0;
  if (mentions > INSTAGRAM_LIMITS.caption.maxMentions) {
    issues.push({
      level: "error",
      message: `Instagram allows ${INSTAGRAM_LIMITS.caption.maxMentions} mentions, this has ${mentions}`,
    });
  }
  return issues;
}

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export function validateMedia(platform: Platform, media: MediaInfo[]): Issue[] {
  return platform === "x" ? validateXMedia(media) : validateInstagramMedia(media);
}

function validateInstagramMedia(media: MediaInfo[]): Issue[] {
  const issues: Issue[] = [];
  const L = INSTAGRAM_LIMITS;
  if (media.length === 0) {
    issues.push({ level: "error", message: "Instagram needs an image or a video" });
    return issues;
  }
  if (media.length > L.carousel.maxItems) {
    issues.push({ level: "error", message: `An Instagram carousel holds ${L.carousel.maxItems} items, this has ${media.length}` });
  }
  for (const m of media) {
    const name = m.filename;
    if (m.kind === "gif") {
      issues.push({ level: "error", message: `${name}: Instagram does not take GIFs` });
      continue;
    }
    if (m.kind === "image") {
      if (!(L.image.mimeTypes as readonly string[]).includes(m.mimeType)) {
        issues.push({ level: "error", message: `${name}: Instagram only takes JPEG images` });
      }
      if (m.sizeBytes > L.image.maxBytes) {
        issues.push({ level: "error", message: `${name}: ${mb(m.sizeBytes)} is over Instagram's ${mb(L.image.maxBytes)} image limit` });
      }
      if (m.width && m.height) {
        const aspect = m.width / m.height;
        // A hair of tolerance for rounding, e.g. 1080x1350 is exactly 4:5.
        if (aspect < L.image.minAspect - 0.005 || aspect > L.image.maxAspect + 0.005) {
          issues.push({
            level: "error",
            message: `${name}: aspect ratio ${aspect.toFixed(2)}:1 is outside Instagram's 4:5 to 1.91:1`,
          });
        }
        if (m.width < L.image.minWidth) {
          issues.push({ level: "warning", message: `${name}: ${m.width}px wide, Instagram will scale it up to ${L.image.minWidth}px` });
        }
      } else {
        issues.push({ level: "warning", message: `${name}: dimensions unknown, aspect ratio not checked` });
      }
      continue;
    }
    // video
    if (!(L.reel.mimeTypes as readonly string[]).includes(m.mimeType)) {
      issues.push({ level: "error", message: `${name}: Instagram takes MP4 or MOV video` });
    }
    if (m.sizeBytes > L.reel.maxBytes) {
      issues.push({ level: "error", message: `${name}: ${mb(m.sizeBytes)} is over Instagram's ${mb(L.reel.maxBytes)} video limit` });
    }
    if (m.durationMs != null) {
      if (m.durationMs < L.reel.minDurationMs) {
        issues.push({ level: "error", message: `${name}: Instagram video must be at least 3 seconds` });
      }
      if (m.durationMs > L.reel.maxDurationMs) {
        issues.push({ level: "error", message: `${name}: Instagram video can be at most 15 minutes` });
      }
    } else {
      issues.push({ level: "warning", message: `${name}: duration unknown, length not checked` });
    }
    if (m.width && m.width > L.reel.maxWidth) {
      issues.push({ level: "error", message: `${name}: ${m.width}px wide, Instagram's maximum is ${L.reel.maxWidth}px` });
    }
  }
  return issues;
}

function validateXMedia(media: MediaInfo[]): Issue[] {
  const issues: Issue[] = [];
  const L = X_LIMITS;
  if (media.length === 0) return issues;

  const images = media.filter((m) => m.kind === "image");
  const gifs = media.filter((m) => m.kind === "gif");
  const videos = media.filter((m) => m.kind === "video");
  const kinds = [images.length > 0, gifs.length > 0, videos.length > 0].filter(Boolean).length;
  if (kinds > 1) {
    issues.push({ level: "error", message: "An X post takes photos, or one GIF, or one video, not a mix" });
  }
  if (images.length > L.maxImages) {
    issues.push({ level: "error", message: `An X post takes ${L.maxImages} photos, this has ${images.length}` });
  }
  if (gifs.length > 1) issues.push({ level: "error", message: "An X post takes one GIF" });
  if (videos.length > 1) issues.push({ level: "error", message: "An X post takes one video" });

  for (const m of media) {
    const name = m.filename;
    if (m.kind === "image") {
      if (!(L.image.mimeTypes as readonly string[]).includes(m.mimeType)) {
        issues.push({ level: "error", message: `${name}: X takes JPG, PNG or WEBP images` });
      }
      if (m.sizeBytes > L.image.maxBytes) {
        issues.push({ level: "error", message: `${name}: ${mb(m.sizeBytes)} is over X's ${mb(L.image.maxBytes)} image limit` });
      }
    } else if (m.kind === "gif") {
      if (m.sizeBytes > L.gif.maxBytes) {
        issues.push({ level: "error", message: `${name}: ${mb(m.sizeBytes)} is over X's ${mb(L.gif.maxBytes)} GIF limit` });
      }
    } else {
      if (!(L.video.mimeTypes as readonly string[]).includes(m.mimeType)) {
        issues.push({ level: "error", message: `${name}: X takes MP4 or MOV video` });
      }
      if (m.sizeBytes > L.video.maxBytes) {
        issues.push({ level: "error", message: `${name}: ${mb(m.sizeBytes)} is over X's ${mb(L.video.maxBytes)} video limit` });
      }
      if (m.durationMs != null) {
        if (m.durationMs < L.video.minDurationMs) {
          issues.push({ level: "error", message: `${name}: X video must be at least half a second` });
        }
        if (m.durationMs > L.video.maxDurationMs) {
          issues.push({
            level: "warning",
            message: `${name}: over 20 minutes, X only takes that from Premium or verified accounts`,
          });
        }
      } else {
        issues.push({ level: "warning", message: `${name}: duration unknown, length not checked` });
      }
      if (m.width && m.height) {
        const aspect = m.width / m.height;
        if (aspect < L.video.minAspect || aspect > L.video.maxAspect) {
          issues.push({ level: "error", message: `${name}: X video aspect ratio must be between 1:3 and 3:1` });
        }
        if (m.width > L.video.maxWidth || m.height > L.video.maxHeight) {
          issues.push({
            level: "warning",
            message: `${name}: ${m.width}x${m.height} is above the 1280x1024 X documents, the upload may be rejected`,
          });
        }
      }
    }
  }
  return issues;
}

/** Caption plus media rules for one target. */
export function validateTarget(
  platform: Platform,
  caption: string,
  media: MediaInfo[],
): Issue[] {
  return [...validateCaption(platform, caption, media.length > 0), ...validateMedia(platform, media)];
}

export const hasErrors = (issues: Issue[]) => issues.some((i) => i.level === "error");
