import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { decrypt, encrypt, loadKey, redact, sign, verifySignature } from "@/lib/crypto";

const key = randomBytes(32);

describe("token encryption", () => {
  it("round-trips", () => {
    const ct = encrypt("secret-token-123", "account-1", key);
    expect(ct).not.toContain("secret-token-123");
    expect(decrypt(ct, "account-1", key)).toBe("secret-token-123");
  });

  it("gives a different ciphertext each time", () => {
    expect(encrypt("same", "a", key)).not.toBe(encrypt("same", "a", key));
  });

  it("will not decrypt on another account's row", () => {
    const ct = encrypt("secret", "account-1", key);
    expect(() => decrypt(ct, "account-2", key)).toThrow();
  });

  it("will not decrypt with another key or after tampering", () => {
    const ct = encrypt("secret", "a", key);
    expect(() => decrypt(ct, "a", randomBytes(32))).toThrow();
    const parts = ct.split(".");
    parts[2] = Buffer.from("tampered").toString("base64url");
    expect(() => decrypt(parts.join("."), "a", key)).toThrow();
    expect(() => decrypt("garbage", "a", key)).toThrow();
  });

  it("refuses a missing or short key", () => {
    expect(() => loadKey(undefined)).toThrow(/not set/);
    expect(() => loadKey(Buffer.from("short").toString("base64"))).toThrow(/32 bytes/);
    expect(loadKey(key.toString("base64")).length).toBe(32);
  });

  it("signs and verifies", () => {
    const sig = sign("state-value", key);
    expect(verifySignature("state-value", sig, key)).toBe(true);
    expect(verifySignature("state-valuf", sig, key)).toBe(false);
    expect(verifySignature("state-value", sig + "x", key)).toBe(false);
  });
});

describe("redact", () => {
  it("strips tokens from strings headed for logs", () => {
    expect(redact("GET /x?access_token=IGQVJabc123&fields=id")).toBe("GET /x?access_token=[redacted]&fields=id");
    expect(redact('{"access_token":"abc.def","refresh_token":"zzz"}')).toBe(
      '{"access_token":"[redacted]","refresh_token":"[redacted]"}',
    );
    expect(redact("Authorization: Bearer abcdefghijklmnop")).toBe("Authorization: Bearer [redacted]");
    expect(redact("nothing secret here")).toBe("nothing secret here");
  });
});
