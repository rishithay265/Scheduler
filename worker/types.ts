import type pg from "pg";
import type { FetchLike } from "../src/lib/platforms/errors";
import type { InstagramAppConfig } from "../src/lib/platforms/instagram";
import type { MediaKind, Platform } from "../src/lib/platforms/limits";
import type { XAppConfig } from "../src/lib/platforms/x";
import type { Email } from "../src/lib/email";

export type Logger = {
  info: (msg: string, fields?: Record<string, unknown>) => void;
  warn: (msg: string, fields?: Record<string, unknown>) => void;
  error: (msg: string, fields?: Record<string, unknown>) => void;
};

/** Where the worker reads media from. Supabase Storage in production, a fake in tests. */
export type MediaStore = {
  /** A URL the platform can fetch without credentials, valid for `expiresSec`. */
  signedUrl: (storagePath: string, expiresSec: number) => Promise<string>;
  /** Bytes [start, end) of the file. */
  readRange: (storagePath: string, start: number, end: number) => Promise<Uint8Array>;
};

export type Settings = {
  /** How long a claim lasts without a heartbeat. */
  leaseMs: number;
  heartbeatMs: number;
  /** Retries after the first try, for temporary errors. */
  maxRetries: number;
  /** Wait before retry 1, 2, 3. */
  backoffMs: number[];
  /** Posts published at the same time by one worker. */
  concurrency: number;
  /** A post this far past its time is failed instead of published late. */
  maxLateMs: number;
  /** A stuck post is put back in the queue at most this many times. */
  maxInterruptions: number;
  pollIntervalMs: number;
};

export const DEFAULT_SETTINGS: Settings = {
  leaseMs: 120_000,
  heartbeatMs: 30_000,
  maxRetries: 3,
  backoffMs: [60_000, 5 * 60_000, 15 * 60_000],
  concurrency: 5,
  maxLateMs: 24 * 60 * 60_000,
  maxInterruptions: 5,
  pollIntervalMs: 60_000,
};

export type Deps = {
  pool: pg.Pool;
  /** AES key for the stored OAuth tokens. */
  key: Buffer;
  workerId: string;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  log: Logger;
  media: MediaStore;
  publishers: Record<Platform, Publisher>;
  apps: { x: XAppConfig | null; instagram: InstagramAppConfig | null };
  /** Null when email is not configured. Alerts are then recorded as skipped. */
  sendEmail: ((email: Email) => Promise<void>) | null;
  appUrl: string;
  settings: Settings;
};

export type JobMedia = {
  id: string;
  storagePath: string;
  filename: string;
  mimeType: string;
  kind: MediaKind;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
};

export type JobAccount = {
  id: string;
  userId: string;
  platform: Platform;
  platformUserId: string;
  username: string;
  status: "active" | "needs_reconnect";
};

export type Job = {
  targetId: string;
  postId: string;
  userId: string;
  platform: Platform;
  /** This claim's token. Every write to the target is conditional on it. */
  claim: string;
  scheduledAt: Date;
  timezone: string;
  /** Tries that failed so far and counted against the retry budget. */
  failures: number;
  caption: string;
  media: JobMedia[];
  account: JobAccount;
  /** An Instagram container left by an earlier try, and what it was built from. */
  containerId: string | null;
  containerFingerprint: string | null;
  user: { email: string; alertEmail: string | null; emailAlerts: boolean; timezone: string };
};

export type PublishResult = { postId: string; url: string | null };

export type Reconciled =
  | { state: "published"; postId: string; url: string | null }
  /** The platform was checked and the post is not there. Publishing again is safe. */
  | { state: "not_published" }
  /** Could not tell. A person has to look. */
  | { state: "unknown"; reason: string };

export type PublishContext = {
  /** The account's access token. */
  token: string;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  media: MediaStore;
  log: Logger;
  /**
   * Must be awaited immediately before the one call that makes the post
   * public. It checks this worker still holds the claim, counts the publish
   * against the account's limit, and commits a marker saying the call is
   * about to go out. It throws if any of that fails, and then the call must
   * not be made.
   */
  beforePublishCall: (opts?: { dailyLimit?: number }) => Promise<void>;
  /** Counts a call other than the publish itself against a limit (Instagram containers). */
  recordUsage: (kind: "container") => Promise<void>;
  /** Remembers an Instagram container so a later try can reuse or check it. */
  saveContainer: (containerId: string, fingerprint: string) => Promise<void>;
};

export type ReconcileInfo = {
  /** When the publish call was sent, by the database clock. */
  requestedAt: Date;
};

export interface Publisher {
  /** Publishes the job once. Throws PublishError with the right `kind` on failure. */
  publish(job: Job, ctx: PublishContext): Promise<PublishResult>;
  /** After a publish call with no clear answer: is the post on the platform? */
  reconcile(job: Job, info: ReconcileInfo, ctx: PublishContext): Promise<Reconciled>;
}
