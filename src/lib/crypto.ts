import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual, createHmac } from "node:crypto";

// AES-256-GCM. Output: v1.<iv>.<ciphertext>.<tag>, each part base64url.
// `aad` ties a ciphertext to the row it belongs to, so a token copied onto
// another account's row will not decrypt.

const VERSION = "v1";

export function loadKey(raw: string | undefined = process.env.TOKEN_ENCRYPTION_KEY): Buffer {
  if (!raw) throw new Error("TOKEN_ENCRYPTION_KEY is not set");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
  }
  return key;
}

export function encrypt(plaintext: string, aad: string, key: Buffer = loadKey()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), ct.toString("base64url"), tag.toString("base64url")].join(".");
}

export function decrypt(payload: string, aad: string, key: Buffer = loadKey()): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("Unrecognised ciphertext format");
  const iv = Buffer.from(parts[1], "base64url");
  const ct = Buffer.from(parts[2], "base64url");
  const tag = Buffer.from(parts[3], "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/** HMAC for signing short-lived values such as the OAuth state cookie. */
export function sign(value: string, key: Buffer = loadKey()): string {
  return createHmac("sha256", key).update(value).digest("base64url");
}

export function verifySignature(value: string, signature: string, key: Buffer = loadKey()): boolean {
  const expected = Buffer.from(sign(value, key));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Removes anything that looks like a token from text headed for a log or the database. */
export function redact(text: string): string {
  return text
    .replace(/(access_token|refresh_token|client_secret|code|code_verifier|token)=([^&\s"']+)/gi, "$1=[redacted]")
    .replace(/("(?:access_token|refresh_token|client_secret)"\s*:\s*")[^"]+"/gi, '$1[redacted]"')
    .replace(/(Bearer|Basic|OAuth)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [redacted]");
}
