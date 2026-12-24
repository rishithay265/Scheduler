import "server-only";
import { createClient } from "@supabase/supabase-js";
import { publicEnv, serverEnv } from "../env";

/**
 * Service-role client. It bypasses row-level security, so it is only used
 * where the user's own client cannot do the job: storing OAuth tokens and
 * creating account rows. Never import this from a Client Component.
 */
export function createAdminClient() {
  return createClient(publicEnv.supabaseUrl, serverEnv.supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
