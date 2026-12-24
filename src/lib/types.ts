import type { MediaKind, Platform } from "./platforms/limits";

export type TargetStatus = "draft" | "scheduled" | "publishing" | "published" | "failed" | "needs_review";
export type AccountStatus = "active" | "needs_reconnect";

export type UserRow = {
  id: string;
  email: string;
  timezone: string;
  email_alerts: boolean;
  alert_email: string | null;
};

export type SocialAccountRow = {
  id: string;
  user_id: string;
  platform: Platform;
  platform_user_id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  status: AccountStatus;
  status_reason: string | null;
  is_mock: boolean;
  access_expires_at: string | null;
  last_refreshed_at: string | null;
  rate_limited_until: string | null;
  connected_at: string;
};

export type MediaRow = {
  id: string;
  user_id: string;
  storage_path: string;
  filename: string;
  mime_type: string;
  kind: MediaKind;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  created_at: string;
};

export type PostTargetRow = {
  id: string;
  post_id: string;
  user_id: string;
  account_id: string;
  platform: Platform;
  caption_override: string | null;
  status: TargetStatus;
  scheduled_at: string | null;
  timezone: string;
  attempt_count: number;
  next_attempt_at: string | null;
  platform_post_id: string | null;
  platform_post_url: string | null;
  published_at: string | null;
  error_kind: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  updated_at: string;
};

export type PostRow = {
  id: string;
  user_id: string;
  caption: string;
  source: "manual" | "csv" | "bulk";
  created_at: string;
  updated_at: string;
};

export type PostWithRelations = PostRow & {
  post_media: { position: number; media: MediaRow }[];
  post_targets: PostTargetRow[];
};

export type PublishAttemptRow = {
  id: string;
  target_id: string;
  attempt_no: number;
  started_at: string;
  finished_at: string | null;
  outcome: string | null;
  error_kind: string | null;
  error_code: string | null;
  error_message: string | null;
};

export type SlotRow = {
  id: string;
  time_of_day: string;
  weekdays: number[];
  active: boolean;
};

export const STATUS_LABEL: Record<TargetStatus, string> = {
  draft: "Draft",
  scheduled: "Scheduled",
  publishing: "Publishing",
  published: "Published",
  failed: "Failed",
  needs_review: "Needs review",
};

/** Columns of post_targets that are safe and useful to send to the browser. */
export const TARGET_COLUMNS =
  "id, post_id, user_id, account_id, platform, caption_override, status, scheduled_at, timezone, attempt_count, next_attempt_at, platform_post_id, platform_post_url, published_at, error_kind, last_error_code, last_error_message, updated_at";

export const ACCOUNT_COLUMNS =
  "id, user_id, platform, platform_user_id, username, display_name, avatar_url, status, status_reason, is_mock, access_expires_at, last_refreshed_at, rate_limited_until, connected_at";

export const MEDIA_COLUMNS =
  "id, user_id, storage_path, filename, mime_type, kind, size_bytes, width, height, duration_ms, created_at";
