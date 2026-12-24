import { NextResponse, type NextRequest } from "next/server";
import { saveConnectedAccount } from "@/lib/connect";
import { redact } from "@/lib/crypto";
import { serverEnv } from "@/lib/env";
import { readOAuthState, stateCookieName } from "@/lib/oauth-state";
import { errorText } from "@/lib/platforms/errors";
import { igExchangeCode, igInspectToken, igListAccounts } from "@/lib/platforms/instagram";
import { INSTAGRAM_LIMITS, type Platform } from "@/lib/platforms/limits";
import { xExchangeCode, xGetMe } from "@/lib/platforms/x";
import { createClient } from "@/lib/supabase/server";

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

    const app = { appId: serverEnv.metaAppId, appSecret: serverEnv.metaAppSecret };
    const token = await igExchangeCode(app, { code, redirectUri });
    step = "profile";
    // What the person actually granted, read from Meta instead of assumed.
    const info = await igInspectToken(app, token.accessToken);
    const missing = INSTAGRAM_LIMITS.scopes.filter((s) => !info.scopes.includes(s));
    if (missing.length > 0) return back("error=missing_permission");
    // One login can grant several Instagram accounts. Each becomes its own connection.
    const accounts = await igListAccounts(token.accessToken);
    if (accounts.length === 0) return back("error=no_instagram_account");
    step = "save";
    for (const account of accounts) {
      await saveConnectedAccount({
        userId: data.user.id,
        platform,
        platformUserId: account.id,
        username: account.username,
        displayName: account.name,
        avatarUrl: account.avatarUrl,
        scopes: info.scopes,
        accessToken: token.accessToken,
        refreshToken: null,
        expiresAt: info.expiresAt ?? token.expiresAt,
      });
    }
    return back(`connected=${encodeURIComponent(accounts.map((a) => a.username).join(", @"))}`);
  } catch (e) {
    // Logged for the operator, with anything token-shaped removed.
    console.error(`[oauth:${platform}] ${step} failed: ${redact(errorText(e))}`);
    return back(`error=${step === "save" ? "save" : step}`);
  }
}
