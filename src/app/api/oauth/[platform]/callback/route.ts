import { NextResponse, type NextRequest } from "next/server";
import { saveConnectedAccount } from "@/lib/connect";
import { redact } from "@/lib/crypto";
import { serverEnv } from "@/lib/env";
import { readOAuthState, stateCookieName } from "@/lib/oauth-state";
import { errorText } from "@/lib/platforms/errors";
import { igExchangeCode, igGetMe, igLongLivedToken } from "@/lib/platforms/instagram";
import { INSTAGRAM_LIMITS, type Platform } from "@/lib/platforms/limits";
import { xExchangeCode, xGetMe } from "@/lib/platforms/x";
import { createClient } from "@/lib/supabase/server";

const PROFESSIONAL = new Set(["BUSINESS", "MEDIA_CREATOR", "CREATOR"]);

// Where X and Instagram send the user back. Exchanges the code for tokens,
// reads the account's profile and stores the account. Tokens are encrypted
// before they are stored and are never sent to the browser.
export async function GET(request: NextRequest, ctx: { params: Promise<{ platform: string }> }) {
  const { platform: raw } = await ctx.params;
  if (raw !== "x" && raw !== "instagram") return NextResponse.json({ error: "Unknown platform" }, { status: 404 });
  const platform: Platform = raw;

  const back = (query: string) => {
    const response = NextResponse.redirect(new URL(`/accounts?${query}`, serverEnv.appUrl));
    response.cookies.set(stateCookieName(platform), "", { path: "/api/oauth", maxAge: 0 });
    return response;
  };
  const params = request.nextUrl.searchParams;

  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return NextResponse.redirect(new URL("/login", request.url));

  if (!serverEnv.isConfigured(platform)) return back("error=config");
  if (params.get("error")) return back("error=denied");

  const saved = readOAuthState(request.cookies.get(stateCookieName(platform))?.value, platform, params.get("state"), data.user.id);
  const code = params.get("code");
  if (!saved || !code) return back("error=state");

  const redirectUri = `${serverEnv.appUrl}/api/oauth/${platform}/callback`;
  let step: "exchange" | "profile" | "save" = "exchange";
  try {
    if (platform === "x") {
      const tokens = await xExchangeCode({ clientId: serverEnv.xClientId, clientSecret: serverEnv.xClientSecret }, { code, codeVerifier: saved.verifier ?? "", redirectUri });
      step = "profile";
      const me = await xGetMe(tokens.accessToken);
      step = "save";
      await saveConnectedAccount({
        userId: data.user.id,
        platform,
        platformUserId: me.id,
        username: me.username,
        displayName: me.name,
        avatarUrl: me.avatarUrl,
        scopes: tokens.scopes,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      });
      return back(`connected=${encodeURIComponent(me.username)}`);
    }

    const app = { appId: serverEnv.instagramAppId, appSecret: serverEnv.instagramAppSecret };
    const short = await igExchangeCode(app, { code, redirectUri });
    const long = await igLongLivedToken(app, short.accessToken);
    step = "profile";
    const me = await igGetMe(long.accessToken);
    // Only Business and Creator accounts can publish through the API.
    if (me.accountType && !PROFESSIONAL.has(me.accountType.toUpperCase())) return back("error=not_professional");
    step = "save";
    await saveConnectedAccount({
      userId: data.user.id,
      platform,
      platformUserId: me.id,
      username: me.username,
      displayName: me.name,
      avatarUrl: me.avatarUrl,
      scopes: [...INSTAGRAM_LIMITS.scopes],
      accessToken: long.accessToken,
      refreshToken: null,
      expiresAt: long.expiresAt,
    });
    return back(`connected=${encodeURIComponent(me.username)}`);
  } catch (e) {
    // Logged for the operator, with anything token-shaped removed.
    console.error(`[oauth:${platform}] ${step} failed: ${redact(errorText(e))}`);
    return back(`error=${step === "save" ? "save" : step}`);
  }
}
