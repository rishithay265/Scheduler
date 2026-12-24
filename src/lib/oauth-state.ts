import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { decrypt, encrypt } from "./crypto";
import type { Platform } from "./platforms/limits";

// What the app remembers between sending someone to a platform's login page
// and their return. It lives in an httpOnly cookie, encrypted with the same
// key as the tokens, so the PKCE verifier never reaches page scripts and the
// cookie cannot be forged.

const AAD = "oauth-state";
export const STATE_TTL_SECONDS = 10 * 60;

export type OAuthState = {
  platform: Platform;
  state: string;
  /** PKCE code verifier. X only. */
  verifier: string | null;
  /** The signed-in user who started the flow. The callback must be the same user. */
  userId: string;
  expiresAt: number;
};

export const stateCookieName = (platform: Platform) => `oauth_${platform}`;

export function newOAuthState(platform: Platform, userId: string): { value: OAuthState; cookie: string; challenge: string | null } {
  const verifier = platform === "x" ? randomBytes(48).toString("base64url") : null;
  const value: OAuthState = {
    platform,
    state: randomBytes(24).toString("base64url"),
    verifier,
    userId,
    expiresAt: Date.now() + STATE_TTL_SECONDS * 1000,
  };
  return {
    value,
    cookie: encrypt(JSON.stringify(value), AAD),
    challenge: verifier ? createHash("sha256").update(verifier).digest("base64url") : null,
  };
}

/** The stored state, or null if the cookie is missing, forged, expired, or for another flow. */
export function readOAuthState(cookie: string | undefined, platform: Platform, returnedState: string | null, userId: string): OAuthState | null {
  if (!cookie || !returnedState) return null;
  let value: OAuthState;
  try {
    value = JSON.parse(decrypt(cookie, AAD)) as OAuthState;
  } catch {
    return null;
  }
  if (value.platform !== platform || value.userId !== userId || value.expiresAt < Date.now()) return null;
  const a = Buffer.from(value.state);
  const b = Buffer.from(returnedState);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return value;
}
