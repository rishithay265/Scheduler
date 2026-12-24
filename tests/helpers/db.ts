import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { encrypt } from "@/lib/crypto";

const root = path.resolve(import.meta.dirname, "../..");

export const TEST_KEY = randomBytes(32);
export const hasDb = Boolean(process.env.TEST_DATABASE_URL);

export type TestDb = {
  pool: pg.Pool;
  url: string;
  close: () => Promise<void>;
};

/** A fresh database with the Supabase shim and the app's schema migration. */
export async function createTestDb(): Promise<TestDb> {
  const adminUrl = process.env.TEST_DATABASE_URL!;
  const name = `sched_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const url = u.toString();
  const pool = new pg.Pool({ connectionString: url, max: 20 });

  const shim = readFileSync(path.join(root, "tests/helpers/supabase-shim.sql"), "utf8");
  await pool.query(shim);
  const dir = path.join(root, "supabase/migrations");
  // The storage migration needs Supabase's storage schema, which a plain Postgres lacks.
  for (const file of readdirSync(dir).sort().filter((f) => f.endsWith(".sql") && !f.includes("storage"))) {
    await pool.query(readFileSync(path.join(dir, file), "utf8"));
  }

  return {
    pool,
    url,
    close: async () => {
      await pool.end();
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      await c.query(`drop database if exists ${name} with (force)`);
      await c.end();
    },
  };
}

export async function createUser(pool: pg.Pool, opts: { email?: string; timezone?: string } = {}): Promise<string> {
  const email = opts.email ?? `${randomUUID()}@example.com`;
  const { rows } = await pool.query(
    "insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id",
    [email, JSON.stringify({ timezone: opts.timezone ?? "UTC" })],
  );
  return rows[0].id;
}

export type TestAccount = { id: string; userId: string; platform: "instagram" | "x"; username: string };

export async function createAccount(
  pool: pg.Pool,
  userId: string,
  platform: "instagram" | "x",
  opts: {
    mock?: boolean;
    username?: string;
    accessToken?: string;
    refreshToken?: string | null;
    expiresAt?: Date | null;
    issuedAt?: Date;
    status?: "active" | "needs_reconnect";
  } = {},
): Promise<TestAccount> {
  const username = opts.username ?? `${platform}_${randomBytes(3).toString("hex")}`;
  const { rows } = await pool.query(
    `insert into social_accounts (user_id, platform, platform_user_id, username, is_mock, status, access_expires_at)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [userId, platform, `pid_${randomBytes(4).toString("hex")}`, username, opts.mock ?? false, opts.status ?? "active", opts.expiresAt ?? null],
  );
  const id = rows[0].id as string;
  if (!opts.mock) {
    await pool.query(
      `insert into social_account_tokens (account_id, access_token_enc, refresh_token_enc, access_expires_at, access_issued_at)
       values ($1, $2, $3, $4, $5)`,
      [
        id,
        encrypt(opts.accessToken ?? "access-1", id, TEST_KEY),
        opts.refreshToken === null ? null : encrypt(opts.refreshToken ?? "refresh-1", id, TEST_KEY),
        opts.expiresAt === undefined ? new Date(Date.now() + 3600_000) : opts.expiresAt,
        opts.issuedAt ?? new Date(),
      ],
    );
  }
  return { id, userId, platform, username };
}

export async function createMedia(pool: pg.Pool, userId: string, opts: { filename?: string; mime?: string } = {}): Promise<string> {
  const filename = opts.filename ?? "a.jpg";
  const mime = opts.mime ?? "image/jpeg";
  const { rows } = await pool.query(
    `insert into media (user_id, storage_path, filename, mime_type, kind, size_bytes, width, height)
     values ($1, $2, $3, $4, $5, 1000, 1080, 1080) returning id`,
    [userId, `${userId}/${randomUUID()}/${filename}`, filename, mime, mime.startsWith("video/") ? "video" : "image"],
  );
  return rows[0].id;
}

/** One post with one target per account. Returns the target ids in account order. */
export async function createPost(
  pool: pg.Pool,
  userId: string,
  accounts: TestAccount[],
  opts: { caption?: string; scheduledAt?: Date; status?: string; mediaIds?: string[] } = {},
): Promise<{ postId: string; targetIds: string[] }> {
  const { rows } = await pool.query("insert into posts (user_id, caption) values ($1, $2) returning id", [
    userId,
    opts.caption ?? "hello",
  ]);
  const postId = rows[0].id as string;
  let pos = 0;
  for (const mediaId of opts.mediaIds ?? []) {
    await pool.query("insert into post_media (post_id, media_id, user_id, position) values ($1, $2, $3, $4)", [postId, mediaId, userId, pos++]);
  }
  const targetIds: string[] = [];
  for (const a of accounts) {
    const r = await pool.query(
      `insert into post_targets (post_id, user_id, account_id, platform, status, scheduled_at)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [postId, userId, a.id, a.platform, opts.status ?? "scheduled", opts.scheduledAt ?? new Date(Date.now() - 1000)],
    );
    targetIds.push(r.rows[0].id);
  }
  return { postId, targetIds };
}

/** Runs `fn` the way PostgREST would for a signed-in user: role `authenticated` plus a JWT subject. */
export async function asUser<T>(pool: pg.Pool, userId: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(userId ? { sub: userId } : {})]);
    await client.query(`set local role ${userId ? "authenticated" : "anon"}`);
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    await client.query("reset role").catch(() => {});
    client.release();
  }
}

export async function getTarget(pool: pg.Pool, id: string) {
  const { rows } = await pool.query("select * from post_targets where id = $1", [id]);
  return rows[0];
}

export async function getAttempts(pool: pg.Pool, targetId: string) {
  const { rows } = await pool.query("select * from publish_attempts where target_id = $1 order by attempt_no", [targetId]);
  return rows;
}
