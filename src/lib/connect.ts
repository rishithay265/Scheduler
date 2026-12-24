import "server-only";
import { randomUUID } from "node:crypto";
import { encrypt } from "./crypto";
import type { Platform } from "./platforms/limits";
import { createAdminClient } from "./supabase/admin";

export type ConnectedAccount = {
  userId: string;
  platform: Platform;
  platformUserId: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  scopes: string[];
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
};

/**
 * Saves a newly connected (or reconnected) account. Tokens are encrypted
 * here, bound to the account's id, and written with the account row in one
 * database transaction. The plain tokens go no further than this function.
 */
export async function saveConnectedAccount(account: ConnectedAccount): Promise<void> {
  const admin = createAdminClient();
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data: existing, error: lookupError } = await admin
      .from("social_accounts")
      .select("id")
      .eq("user_id", account.userId)
      .eq("platform", account.platform)
      .eq("platform_user_id", account.platformUserId)
      .maybeSingle();
    if (lookupError) throw new Error(`Could not look up the account: ${lookupError.message}`);

    const id = existing?.id ?? randomUUID();
    const { error } = await admin.rpc("connect_social_account", {
      p_account_id: id,
      p_user_id: account.userId,
      p_platform: account.platform,
      p_platform_user_id: account.platformUserId,
      p_username: account.username,
      p_display_name: account.displayName,
      p_avatar_url: account.avatarUrl,
      p_scopes: account.scopes,
      p_access_token_enc: encrypt(account.accessToken, id),
      p_refresh_token_enc: account.refreshToken ? encrypt(account.refreshToken, id) : null,
      p_access_expires_at: account.expiresAt ? account.expiresAt.toISOString() : null,
    });
    if (!error) return;
    // 23505: the same account was connected in another tab between the lookup and the save. Look again.
    if (error.code !== "23505" || attempt === 1) throw new Error(`Could not save the account: ${error.message}`);
  }
}
