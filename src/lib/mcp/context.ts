import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { publicEnv } from "../env";
import { isValidTimezone } from "../time";

const noSession = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;

/**
 * Checks the bearer token an agent sent. It must be an access token that
 * this project's Supabase Auth issued to a signed-in user, which is what
 * Supabase's OAuth 2.1 server hands an agent after the user approves it.
 */
export async function verifyBearer(_req: Request, token?: string): Promise<AuthInfo | undefined> {
  if (!token) return undefined;
  const supabase = createClient(publicEnv.supabaseUrl, publicEnv.supabaseKey, { auth: noSession });
  // Verifies the signature against the project's public keys and checks expiry.
  const { data, error } = await supabase.auth.getClaims(token);
  if (error || !data) return undefined;
  const claims = data.claims as Record<string, unknown>;
  if (typeof claims.sub !== "string" || claims.role !== "authenticated") return undefined;
  return {
    token,
    clientId: typeof claims.client_id === "string" ? claims.client_id : "session",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    extra: { userId: claims.sub },
  };
}

export type AgentContext = {
  /** Acts as the user: every query goes through row-level security. */
  supabase: SupabaseClient;
  user: { id: string; timezone: string };
};

/** A Supabase client that carries the agent's token, plus the user's settings. */
export async function agentContext(auth: AuthInfo | undefined): Promise<AgentContext> {
  const userId = auth?.extra?.userId;
  if (!auth || typeof userId !== "string") throw new Error("Not signed in.");
  const supabase = createClient(publicEnv.supabaseUrl, publicEnv.supabaseKey, {
    auth: noSession,
    global: { headers: { Authorization: `Bearer ${auth.token}` } },
  });
  const { data, error } = await supabase.from("users").select("timezone").eq("id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  const timezone = data && isValidTimezone(data.timezone) ? data.timezone : "UTC";
  return { supabase, user: { id: userId, timezone } };
}
