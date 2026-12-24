import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { loadKey } from "../src/lib/crypto";
import { emailConfigFromEnv, sendEmail } from "../src/lib/email";
import { createLogger } from "./log";
import { createPublishers } from "./publishers";
import { createSupabaseMediaStore } from "./storage";
import { DEFAULT_SETTINGS, type Deps } from "./types";

function required(env: NodeJS.ProcessEnv, name: string, ...alternatives: string[]): string {
  for (const key of [name, ...alternatives]) if (env[key]) return env[key]!;
  throw new Error(`Missing environment variable ${name}. See .env.example.`);
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number`);
  return n;
}

/**
 * TLS for the database connection. Hosted Postgres needs it. Supabase signs
 * its database certificates with its own CA, so full verification needs that
 * CA file (DATABASE_CA_CERT). Without it the connection is still encrypted.
 */
function sslFor(env: NodeJS.ProcessEnv, url: string): pg.PoolConfig["ssl"] {
  const mode = env.DATABASE_SSL ?? (/@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url) ? "disable" : "require");
  if (mode === "disable") return false;
  if (env.DATABASE_CA_CERT) {
    const ca = existsSync(env.DATABASE_CA_CERT) ? readFileSync(env.DATABASE_CA_CERT, "utf8") : env.DATABASE_CA_CERT;
    return { ca, rejectUnauthorized: true };
  }
  if (mode === "verify") return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

export function loadDeps(env: NodeJS.ProcessEnv = process.env): Deps {
  const databaseUrl = required(env, "DATABASE_URL");
  const workerId = `${hostname()}-${process.pid}-${randomBytes(3).toString("hex")}`;
  const log = createLogger({ worker: workerId });
  const pool = new pg.Pool({ connectionString: databaseUrl, ssl: sslFor(env, databaseUrl), max: 10, idleTimeoutMillis: 30_000 });
  // Without this, a dropped idle connection is an unhandled error and takes the process down.
  pool.on("error", (e) => log.warn("idle database connection error", { error: e.message }));

  const emailConfig = emailConfigFromEnv(env);
  const settings = {
    ...DEFAULT_SETTINGS,
    pollIntervalMs: positiveInt(env.WORKER_POLL_INTERVAL_MS, DEFAULT_SETTINGS.pollIntervalMs, "WORKER_POLL_INTERVAL_MS"),
    concurrency: positiveInt(env.WORKER_CONCURRENCY, DEFAULT_SETTINGS.concurrency, "WORKER_CONCURRENCY"),
  };

  return {
    pool,
    key: loadKey(env.TOKEN_ENCRYPTION_KEY),
    workerId,
    fetch: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    media: createSupabaseMediaStore(required(env, "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL"), required(env, "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY")),
    publishers: createPublishers(),
    apps: {
      x: env.X_CLIENT_ID && env.X_CLIENT_SECRET ? { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET } : null,
      instagram: env.INSTAGRAM_APP_ID && env.INSTAGRAM_APP_SECRET ? { appId: env.INSTAGRAM_APP_ID, appSecret: env.INSTAGRAM_APP_SECRET } : null,
    },
    sendEmail: emailConfig ? (email) => sendEmail(emailConfig, email) : null,
    appUrl: (env.APP_URL ?? "http://localhost:3000").replace(/\/$/, ""),
    settings,
  };
}
