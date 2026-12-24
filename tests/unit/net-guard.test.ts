import { describe, expect, it } from "vitest";
import { assertPublicHttpsUrl, isPrivateAddress } from "@/lib/net-guard";

const resolves = (...addresses: string[]) => async () => addresses;

describe("isPrivateAddress", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "not-an-ip"])(
    "%s is private",
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.0.1", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("%s is public", (ip) =>
    expect(isPrivateAddress(ip)).toBe(false),
  );
});

describe("assertPublicHttpsUrl", () => {
  it("accepts a public https URL", async () => {
    const url = await assertPublicHttpsUrl("https://cdn.example.com/a/b.jpg?x=1", resolves("93.184.216.34"));
    expect(url.hostname).toBe("cdn.example.com");
  });

  it("rejects http, credentials, odd ports and nonsense", async () => {
    await expect(assertPublicHttpsUrl("http://example.com/a.jpg", resolves("93.184.216.34"))).rejects.toThrow(/https/);
    await expect(assertPublicHttpsUrl("https://user:pw@example.com/a.jpg", resolves("93.184.216.34"))).rejects.toThrow(/username/);
    await expect(assertPublicHttpsUrl("https://example.com:8443/a.jpg", resolves("93.184.216.34"))).rejects.toThrow(/port/);
    await expect(assertPublicHttpsUrl("file:///etc/passwd", resolves("93.184.216.34"))).rejects.toThrow(/https/);
    await expect(assertPublicHttpsUrl("nope", resolves("93.184.216.34"))).rejects.toThrow(/valid URL/);
  });

  it("rejects hosts that are or resolve to private addresses", async () => {
    await expect(assertPublicHttpsUrl("https://localhost/a.jpg", resolves("93.184.216.34"))).rejects.toThrow(/not public/);
    await expect(assertPublicHttpsUrl("https://169.254.169.254/latest/meta-data", resolves())).rejects.toThrow(/not public/);
    await expect(assertPublicHttpsUrl("https://[::1]/a.jpg", resolves())).rejects.toThrow(/not public/);
    await expect(assertPublicHttpsUrl("https://internal.example.com/a.jpg", resolves("10.0.0.5"))).rejects.toThrow(/not public/);
    // One private address among several is enough to refuse.
    await expect(assertPublicHttpsUrl("https://mixed.example.com/a.jpg", resolves("93.184.216.34", "127.0.0.1"))).rejects.toThrow(/not public/);
    await expect(assertPublicHttpsUrl("https://db.internal/a.jpg", resolves("93.184.216.34"))).rejects.toThrow(/not public/);
  });

  it("reports a host that does not resolve", async () => {
    await expect(
      assertPublicHttpsUrl("https://missing.example.com/a.jpg", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toThrow(/could not be found/);
  });
});
