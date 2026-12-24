import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asUser, createAccount, createMedia, createPost, createTestDb, createUser, getTarget, hasDb, type TestAccount, type TestDb } from "../helpers/db";

describe.skipIf(!hasDb)("row-level security and write guards", () => {
  let db: TestDb;
  let alice: string;
  let bob: string;
  let aliceIg: TestAccount;
  let bobX: TestAccount;
  let bobTarget: string;
  let bobPost: string;
  let bobMedia: string;

  beforeAll(async () => {
    db = await createTestDb();
    alice = await createUser(db.pool, { email: "alice@example.com", timezone: "Europe/London" });
    bob = await createUser(db.pool, { email: "bob@example.com" });
    aliceIg = await createAccount(db.pool, alice, "instagram");
    bobX = await createAccount(db.pool, bob, "x");
    bobMedia = await createMedia(db.pool, bob);
    const p = await createPost(db.pool, bob, [bobX], { mediaIds: [bobMedia], scheduledAt: new Date(Date.now() + 3600_000) });
    bobPost = p.postId;
    bobTarget = p.targetIds[0];
    await db.pool.query("insert into posting_slots (user_id, time_of_day) values ($1, '09:00')", [bob]);
    await db.pool.query(
      "insert into publish_attempts (target_id, user_id, attempt_no, worker_id) values ($1, $2, 1, 'w')",
      [bobTarget, bob],
    );
    await db.pool.query("insert into usage_events (account_id, user_id, platform, kind) values ($1, $2, 'x', 'publish')", [bobX.id, bob]);
    await db.pool.query(
      "insert into notifications (user_id, kind, dedupe_key, subject, body) values ($1, 'post_failed', 'k1', 's', 'b')",
      [bob],
    );
  });
  afterAll(async () => db?.close());

  it("has RLS switched on for every table in public", async () => {
    const { rows } = await db.pool.query(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`,
    );
    expect(rows).toEqual([]);
  });

  // New Supabase projects give the service role nothing on public tables by
  // default. The server key must still be able to save a connected account.
  it("lets the service role look up and save an account, and never read tokens", async () => {
    const c = await db.pool.connect();
    const id = "5f0f3a52-6a0e-4d53-9d8e-2b1c6f0a9e11";
    try {
      await c.query("begin");
      await c.query("set local role service_role");
      expect((await c.query("select id from social_accounts where user_id = $1", [alice])).rows.length).toBe(1);
      await c.query(
        "select connect_social_account($1, $2, 'instagram', '178400001', 'newshop', 'New Shop', null, '{instagram_basic}', 'enc-access', null, null)",
        [id, alice],
      );
      expect((await c.query("select username from social_accounts where id = $1", [id])).rows[0].username).toBe("newshop");
      await c.query("savepoint s");
      const denied = await c.query("select * from social_account_tokens").catch((e) => e);
      expect(denied.code).toBe("42501");
      await c.query("rollback to savepoint s");
      await c.query("commit");
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      await c.query("reset role").catch(() => {});
      c.release();
    }
    const saved = await db.pool.query("select access_token_enc, access_expires_at from social_account_tokens where account_id = $1", [id]);
    expect(saved.rows).toEqual([{ access_token_enc: "enc-access", access_expires_at: null }]);
    // A signed-in user cannot call it, so nobody can plant an account from the browser.
    const asAlice = await asUser(db.pool, alice, (cl) =>
      cl.query("select connect_social_account($1, $2, 'x', '99', 'evil', null, null, '{}', 'x', null, null)", [id, alice]),
    ).catch((e) => e);
    expect(asAlice.code).toBe("42501");
    await db.pool.query("delete from social_accounts where id = $1", [id]);
  });

  it("creates the profile row from the auth user, with the signup timezone", async () => {
    const { rows } = await db.pool.query("select email, timezone from users where id = $1", [alice]);
    expect(rows[0]).toEqual({ email: "alice@example.com", timezone: "Europe/London" });
  });

  it("shows a user only their own rows", async () => {
    const tables = ["users", "social_accounts", "media", "posts", "post_media", "post_targets", "publish_attempts", "posting_slots", "usage_events", "notifications"];
    await asUser(db.pool, alice, async (c) => {
      for (const table of tables) {
        const { rows } = await c.query(`select * from ${table}`);
        const owner = table === "users" ? "id" : "user_id";
        expect(rows.every((r) => r[owner] === alice), `${table} leaked another user's rows`).toBe(true);
      }
      expect((await c.query("select * from posts")).rows).toHaveLength(0);
    });
    await asUser(db.pool, bob, async (c) => {
      for (const table of tables) {
        const { rows } = await c.query(`select * from ${table}`);
        expect(rows.length, `${table} should show bob his row`).toBeGreaterThan(0);
      }
    });
  });

  it("never lets a browser role read tokens", async () => {
    await expect(asUser(db.pool, alice, (c) => c.query("select * from social_account_tokens"))).rejects.toThrow(/permission denied/);
    await expect(asUser(db.pool, null, (c) => c.query("select * from social_account_tokens"))).rejects.toThrow(/permission denied/);
  });

  it("gives a signed-out visitor nothing", async () => {
    for (const table of ["users", "posts", "post_targets", "media", "social_accounts"]) {
      await expect(asUser(db.pool, null, (c) => c.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
    }
  });

  it("stops writes to another user's rows", async () => {
    await asUser(db.pool, alice, async (c) => {
      expect((await c.query("update posts set caption = 'hacked' where id = $1", [bobPost])).rowCount).toBe(0);
      expect((await c.query("delete from posts where id = $1", [bobPost])).rowCount).toBe(0);
      expect((await c.query("update post_targets set status = 'draft' where id = $1", [bobTarget])).rowCount).toBe(0);
      expect((await c.query("delete from social_accounts where id = $1", [bobX.id])).rowCount).toBe(0);
    });
    await expect(
      asUser(db.pool, alice, (c) => c.query("insert into posts (user_id, caption) values ($1, 'as bob')", [bob])),
    ).rejects.toThrow(/row-level security/);
  });

  it("stops a post from pointing at another user's account or media", async () => {
    await expect(
      asUser(db.pool, alice, async (c) => {
        const { rows } = await c.query("insert into posts (user_id, caption) values ($1, 'x') returning id", [alice]);
        await c.query(
          "insert into post_targets (post_id, user_id, account_id, platform, status) values ($1, $2, $3, 'x', 'draft')",
          [rows[0].id, alice, bobX.id],
        );
      }),
    ).rejects.toThrow(/foreign key/);
    await expect(
      asUser(db.pool, alice, async (c) => {
        const { rows } = await c.query("insert into posts (user_id, caption) values ($1, 'x') returning id", [alice]);
        await c.query("insert into post_media (post_id, media_id, user_id, position) values ($1, $2, $3, 0)", [rows[0].id, bobMedia, alice]);
      }),
    ).rejects.toThrow(/foreign key/);
  });

  it("lets a user edit only their settings columns and not connect accounts directly", async () => {
    await asUser(db.pool, alice, (c) => c.query("update users set timezone = 'Asia/Tokyo' where id = $1", [alice]));
    await expect(asUser(db.pool, alice, (c) => c.query("update users set email = 'x@y.z' where id = $1", [alice]))).rejects.toThrow(/permission denied/);
    await expect(asUser(db.pool, alice, (c) => c.query("update users set timezone = 'Not/AZone' where id = $1", [alice]))).rejects.toThrow(/check constraint/);
    await expect(
      asUser(db.pool, alice, (c) =>
        c.query("insert into social_accounts (user_id, platform, platform_user_id, username) values ($1, 'x', '1', 'me')", [alice]),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asUser(db.pool, alice, (c) => c.query("update social_accounts set status = 'active' where id = $1", [aliceIg.id])),
    ).rejects.toThrow(/permission denied/);
  });

  describe("post_targets state guard", () => {
    it("refuses a new target that claims to be published, and resets worker columns", async () => {
      const acct = await createAccount(db.pool, alice, "x");
      await expect(
        asUser(db.pool, alice, async (c) => {
          const { rows } = await c.query("insert into posts (user_id) values ($1) returning id", [alice]);
          await c.query(
            "insert into post_targets (post_id, user_id, account_id, platform, status, scheduled_at) values ($1, $2, $3, 'x', 'published', now())",
            [rows[0].id, alice, acct.id],
          );
        }),
      ).rejects.toThrow(/must be draft or scheduled/);

      const id = await asUser(db.pool, alice, async (c) => {
        const { rows } = await c.query("insert into posts (user_id) values ($1) returning id", [alice]);
        const t = await c.query(
          `insert into post_targets (post_id, user_id, account_id, platform, status, scheduled_at, platform_post_id, attempt_count, published_at)
           values ($1, $2, $3, 'x', 'scheduled', now(), 'forged', 7, now()) returning id`,
          [rows[0].id, alice, acct.id],
        );
        return t.rows[0].id as string;
      });
      const row = await getTarget(db.pool, id);
      expect(row.platform_post_id).toBeNull();
      expect(row.attempt_count).toBe(0);
      expect(row.published_at).toBeNull();
    });

    it("needs a time before a target can be scheduled", async () => {
      const acct = await createAccount(db.pool, alice, "x");
      await expect(
        asUser(db.pool, alice, async (c) => {
          const { rows } = await c.query("insert into posts (user_id) values ($1) returning id", [alice]);
          await c.query("insert into post_targets (post_id, user_id, account_id, platform, status) values ($1, $2, $3, 'x', 'scheduled')", [rows[0].id, alice, acct.id]);
        }),
      ).rejects.toThrow(/check constraint/);
    });

    it("locks a target while it is publishing and after it is published", async () => {
      const acct = await createAccount(db.pool, alice, "x");
      const { postId, targetIds } = await createPost(db.pool, alice, [acct], { status: "publishing" });
      const id = targetIds[0];
      await expect(asUser(db.pool, alice, (c) => c.query("update post_targets set status = 'draft' where id = $1", [id]))).rejects.toThrow(/being published right now/);
      await expect(asUser(db.pool, alice, (c) => c.query("delete from post_targets where id = $1", [id]))).rejects.toThrow(/being published right now/);
      await expect(asUser(db.pool, alice, (c) => c.query("delete from posts where id = $1", [postId]))).rejects.toThrow(/being published right now/);
      await expect(asUser(db.pool, alice, (c) => c.query("delete from social_accounts where id = $1", [acct.id]))).rejects.toThrow(/being published right now/);

      await db.pool.query("update post_targets set status = 'published', published_at = now(), platform_post_id = '99' where id = $1", [id]);
      await expect(asUser(db.pool, alice, (c) => c.query("update post_targets set status = 'scheduled' where id = $1", [id]))).rejects.toThrow(/published post cannot be changed/);
      await expect(asUser(db.pool, alice, (c) => c.query("update post_targets set scheduled_at = now() where id = $1", [id]))).rejects.toThrow(/published post cannot be changed/);
    });

    it("allows only the moves a person should make", async () => {
      const acct = await createAccount(db.pool, alice, "x");
      const { targetIds } = await createPost(db.pool, alice, [acct], { status: "scheduled", scheduledAt: new Date(Date.now() + 3600_000) });
      const id = targetIds[0];
      await expect(asUser(db.pool, alice, (c) => c.query("update post_targets set status = 'published' where id = $1", [id]))).rejects.toThrow(/status cannot go from scheduled to published/);
      await expect(asUser(db.pool, alice, (c) => c.query("update post_targets set status = 'publishing' where id = $1", [id]))).rejects.toThrow(/status cannot go/);
      await asUser(db.pool, alice, (c) => c.query("update post_targets set status = 'draft' where id = $1", [id]));
      await asUser(db.pool, alice, (c) => c.query("update post_targets set status = 'scheduled', platform_post_id = 'forged', attempt_count = 2 where id = $1", [id]));
      const row = await getTarget(db.pool, id);
      expect(row.status).toBe("scheduled");
      expect(row.platform_post_id).toBeNull();
      expect(row.attempt_count).toBe(0);
    });

    it("resets the retry counter on a manual retry of a failed target", async () => {
      const acct = await createAccount(db.pool, alice, "x");
      const { targetIds } = await createPost(db.pool, alice, [acct], { status: "scheduled" });
      const id = targetIds[0];
      await db.pool.query(
        "update post_targets set status = 'failed', attempt_count = 4, error_kind = 'transient', last_error_message = 'boom', next_attempt_at = now() where id = $1",
        [id],
      );
      await asUser(db.pool, alice, (c) => c.query("update post_targets set status = 'scheduled', scheduled_at = now() where id = $1", [id]));
      const row = await getTarget(db.pool, id);
      expect(row).toMatchObject({ status: "scheduled", attempt_count: 0, error_kind: null, last_error_message: null, next_attempt_at: null });
    });

    it("lets the user close a needs_review target as published, with a link", async () => {
      const acct = await createAccount(db.pool, alice, "x");
      const { targetIds } = await createPost(db.pool, alice, [acct], { status: "scheduled" });
      const id = targetIds[0];
      await db.pool.query("update post_targets set status = 'needs_review', last_error_message = 'unknown' where id = $1", [id]);
      await asUser(db.pool, alice, (c) =>
        c.query("update post_targets set status = 'published', platform_post_url = 'https://x.com/a/status/1' where id = $1", [id]),
      );
      const row = await getTarget(db.pool, id);
      expect(row.status).toBe("published");
      expect(row.platform_post_url).toBe("https://x.com/a/status/1");
      expect(row.published_at).not.toBeNull();
      expect(row.last_error_message).toBeNull();
    });
  });

  describe("save_posts and duplicate_posts", () => {
    it("creates a post with media and targets in one call, as the caller", async () => {
      const x = await createAccount(db.pool, alice, "x");
      const media = await createMedia(db.pool, alice);
      const when = new Date(Date.now() + 86_400_000).toISOString();
      const ids = await asUser(db.pool, alice, async (c) => {
        const { rows } = await c.query("select save_posts($1::jsonb) as id", [
          JSON.stringify([
            {
              caption: "from rpc",
              source: "csv",
              media_ids: [media],
              targets: [
                { account_id: x.id, status: "scheduled", scheduled_at: when, timezone: "Europe/London", caption_override: "x only" },
                { account_id: aliceIg.id, status: "scheduled", scheduled_at: when, timezone: "Europe/London" },
              ],
            },
          ]),
        ]);
        return rows.map((r) => r.id as string);
      });
      expect(ids).toHaveLength(1);
      const { rows: targets } = await db.pool.query("select platform, status, caption_override, user_id from post_targets where post_id = $1 order by platform", [ids[0]]);
      expect(targets).toEqual([
        { platform: "instagram", status: "scheduled", caption_override: null, user_id: alice },
        { platform: "x", status: "scheduled", caption_override: "x only", user_id: alice },
      ]);
      const { rows: pm } = await db.pool.query("select media_id from post_media where post_id = $1", [ids[0]]);
      expect(pm).toEqual([{ media_id: media }]);
    });

    it("rolls the whole batch back when one row is bad", async () => {
      const before = (await db.pool.query("select count(*)::int as n from posts where user_id = $1", [alice])).rows[0].n;
      await expect(
        asUser(db.pool, alice, (c) =>
          c.query("select save_posts($1::jsonb)", [
            JSON.stringify([
              { caption: "good", targets: [] },
              { caption: "bad", targets: [{ account_id: bobX.id, status: "draft" }] },
            ]),
          ]),
        ),
      ).rejects.toThrow(/account .* not found/);
      const after = (await db.pool.query("select count(*)::int as n from posts where user_id = $1", [alice])).rows[0].n;
      expect(after).toBe(before);
    });

    it("refuses another user's media", async () => {
      await expect(
        asUser(db.pool, alice, (c) => c.query("select save_posts($1::jsonb)", [JSON.stringify([{ caption: "x", media_ids: [bobMedia], targets: [] }])])),
      ).rejects.toThrow(/foreign key/);
    });

    it("updates a post without touching its published target", async () => {
      const x = await createAccount(db.pool, alice, "x");
      const { postId, targetIds } = await createPost(db.pool, alice, [x, aliceIg], { status: "scheduled", scheduledAt: new Date(Date.now() + 3600_000) });
      await db.pool.query("update post_targets set status = 'published', published_at = now() where id = $1", [targetIds[0]]);
      const when = new Date(Date.now() + 7200_000).toISOString();
      await asUser(db.pool, alice, (c) =>
        c.query("select save_posts($1::jsonb)", [
          JSON.stringify([{ id: postId, caption: "edited", media_ids: [], targets: [{ account_id: aliceIg.id, status: "draft", scheduled_at: when, timezone: "UTC" }] }]),
        ]),
      );
      const published = await getTarget(db.pool, targetIds[0]);
      const other = await getTarget(db.pool, targetIds[1]);
      expect(published.status).toBe("published");
      expect(other.status).toBe("draft");
      expect(new Date(other.scheduled_at).toISOString()).toBe(when);
      expect((await db.pool.query("select caption from posts where id = $1", [postId])).rows[0].caption).toBe("edited");
    });

    it("duplicates as drafts and only the caller's posts", async () => {
      const x = await createAccount(db.pool, alice, "x");
      const { postId } = await createPost(db.pool, alice, [x], { caption: "original", status: "scheduled", scheduledAt: new Date(Date.now() + 3600_000) });
      const ids = await asUser(db.pool, alice, async (c) => (await c.query("select duplicate_posts($1::uuid[]) as id", [[postId]])).rows.map((r) => r.id));
      const { rows } = await db.pool.query("select p.caption, t.status from posts p join post_targets t on t.post_id = p.id where p.id = $1", [ids[0]]);
      expect(rows).toEqual([{ caption: "original", status: "draft" }]);
      await expect(asUser(db.pool, alice, (c) => c.query("select duplicate_posts($1::uuid[])", [[bobPost]]))).rejects.toThrow(/not found/);
    });
  });
});
