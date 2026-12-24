import { NextResponse, type NextRequest } from "next/server";

// For uptime checks. `?deep=1` adds which integrations have their keys set
// (yes or no, never a value) and whether agent sign-in for the MCP server is
// switched on in Supabase.

type OauthState = "ready" | "not_enabled" | "unreachable" | "unknown";

async function mcpOauth(supabaseUrl: string | undefined): Promise<OauthState> {
  if (!supabaseUrl) return "unknown";
  try {
    const res = await fetch(`${supabaseUrl.replace(/\/$/, "")}/.well-known/oauth-authorization-server/auth/v1`, {
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
    });
    if (!res.ok) return "not_enabled";
    const meta = (await res.json()) as { authorization_endpoint?: string };
    return meta.authorization_endpoint ? "ready" : "not_enabled";
  } catch {
    return "unreachable";
  }
}

export async function GET(request: NextRequest) {
  if (request.nextUrl.searchParams.get("deep") !== "1") return NextResponse.json({ ok: true });
  const env = process.env;
  return NextResponse.json(
    {
      ok: true,
      configured: {
        supabase: Boolean(env.NEXT_PUBLIC_SUPABASE_URL && (env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY) && (env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SECRET_KEY)),
        token_encryption: Boolean(env.TOKEN_ENCRYPTION_KEY),
        app_url: Boolean(env.APP_URL),
        x: Boolean(env.X_CLIENT_ID && env.X_CLIENT_SECRET),
        instagram: Boolean(env.META_APP_ID && env.META_APP_SECRET && env.INSTAGRAM_LOGIN_CONFIG_ID),
        email_alerts: env.EMAIL_ALERTS_CONFIGURED === "true" || Boolean(env.RESEND_API_KEY),
      },
      mcp_oauth: await mcpOauth(env.NEXT_PUBLIC_SUPABASE_URL),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
