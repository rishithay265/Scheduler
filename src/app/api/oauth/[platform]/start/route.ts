import { NextResponse, type NextRequest } from "next/server";
import { serverEnv } from "@/lib/env";
import { STATE_TTL_SECONDS, newOAuthState, stateCookieName } from "@/lib/oauth-state";
import { igAuthorizeUrl } from "@/lib/platforms/instagram";
import type { Platform } from "@/lib/platforms/limits";
import { xAuthorizeUrl } from "@/lib/platforms/x";
import { createClient } from "@/lib/supabase/server";

// Sends the signed-in user to X's or Meta's own login page. The app
// never sees a password: the platform hands back a code that the callback
// exchanges for tokens.
export async function GET(request: NextRequest, ctx: { params: Promise<{ platform: string }> }) {
  const { platform: raw } = await ctx.params;
  if (raw !== "x" && raw !== "instagram") return NextResponse.json({ error: "Unknown platform" }, { status: 404 });
  const platform: Platform = raw;

  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return NextResponse.redirect(new URL("/login", request.url));

  if (!serverEnv.isConfigured(platform) || !process.env.TOKEN_ENCRYPTION_KEY) {
    return NextResponse.redirect(new URL("/accounts?error=config", request.url));
  }

  const redirectUri = `${serverEnv.appUrl}/api/oauth/${platform}/callback`;
  const { value, cookie, challenge } = newOAuthState(platform, data.user.id);
  const target =
    platform === "x"
      ? xAuthorizeUrl({ clientId: serverEnv.xClientId, redirectUri, state: value.state, codeChallenge: challenge! })
      : igAuthorizeUrl({ appId: serverEnv.metaAppId, configId: serverEnv.instagramLoginConfigId, redirectUri, state: value.state });

  const response = NextResponse.redirect(target);
  response.cookies.set(stateCookieName(platform), cookie, {
    httpOnly: true,
    secure: serverEnv.appUrl.startsWith("https://"),
    sameSite: "lax",
    path: "/api/oauth",
    maxAge: STATE_TTL_SECONDS,
  });
  return response;
}
