import { describe, expect, it } from "vitest";
import { accountPasswordSchema, accountUsernameSchema } from "@ccp/protocol";
import {
  DUMMY_PASSWORD_HASH,
  generateAccountSessionToken,
  generateDeviceCredential,
  hashAccountSessionToken,
  hashPassword,
  timingSafeEqualStrings,
  verifyPassword,
} from "../src/auth.js";
import { loadServerConfig } from "../src/config.js";

describe("password hashing", () => {
  it("produces salted scrypt hashes that verify only the right password", () => {
    const first = hashPassword("correct horse battery staple");
    const second = hashPassword("correct horse battery staple");
    expect(first).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(first).not.toBe(second);
    expect(first).not.toContain("correct horse battery staple");
    expect(verifyPassword("correct horse battery staple", first)).toBe(true);
    expect(verifyPassword("correct horse battery staple", second)).toBe(true);
    expect(verifyPassword("correct horse battery stapl", first)).toBe(false);
    expect(verifyPassword("", first)).toBe(false);
  });

  it("ships a valid dummy hash for unknown-user timing checks", () => {
    expect(DUMMY_PASSWORD_HASH.startsWith("scrypt$16384$8$1$")).toBe(true);
    expect(verifyPassword("dummy-password-for-timing-only", DUMMY_PASSWORD_HASH)).toBe(true);
    expect(verifyPassword("anything-else", DUMMY_PASSWORD_HASH)).toBe(false);
  });

  it("rejects malformed hashes and unexpected scrypt parameters without throwing", () => {
    expect(verifyPassword("pw", null)).toBe(false);
    expect(verifyPassword("pw", undefined)).toBe(false);
    expect(verifyPassword("pw", "")).toBe(false);
    expect(verifyPassword("pw", "plaintext")).toBe(false);
    expect(verifyPassword("pw", "scrypt$1$2$3$salt$hash")).toBe(false);
    // A hash generated with weaker parameters must not be accepted (no downgrade).
    const salt = Buffer.alloc(16, 1).toString("base64url");
    const digest = Buffer.alloc(64, 2).toString("base64url");
    expect(verifyPassword("pw", `scrypt$1024$8$1$${salt}$${digest}`)).toBe(false);
    expect(verifyPassword("pw", `scrypt$16384$8$1$${salt}$${digest}`)).toBe(false);
    expect(verifyPassword("pw", `scrypt$16384$8$1$${salt}$not-base64`)).toBe(false);
  });

  it("validates usernames and passwords through the protocol schemas", () => {
    expect(accountUsernameSchema.parse("  Alice.Smith ")).toBe("alice.smith");
    expect(accountUsernameSchema.safeParse("ab").success).toBe(false);
    expect(accountUsernameSchema.safeParse("bad name").success).toBe(false);
    expect(accountUsernameSchema.safeParse("-leading").success).toBe(false);
    expect(accountUsernameSchema.safeParse("a".repeat(33)).success).toBe(false);
    expect(accountPasswordSchema.safeParse("short").success).toBe(false);
    expect(accountPasswordSchema.safeParse("long-enough-pw").success).toBe(true);
  });
});

describe("session and device tokens", () => {
  it("generates opaque tokens and only hashes admin session tokens", () => {
    const session = generateAccountSessionToken();
    expect(session).toMatch(/^ccp_sess_[A-Za-z0-9_-]{43}$/);
    expect(generateAccountSessionToken()).not.toBe(session);
    const hash = hashAccountSessionToken(session);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(session);
    expect(hashAccountSessionToken(session)).toBe(hash);
    expect(hashAccountSessionToken(`${session}x`)).not.toBe(hash);

    const device = generateDeviceCredential();
    expect(device).toMatch(/^ccp_[A-Za-z0-9_-]{43}$/);
    expect(generateDeviceCredential()).not.toBe(device);
  });

  it("compares strings in constant time without leaking length", () => {
    expect(timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(timingSafeEqualStrings("abc", "abd")).toBe(false);
    expect(timingSafeEqualStrings("abc", "abcdef")).toBe(false);
  });
});

describe("login rate-limit configuration", () => {
  it("parses CCP_LOGIN_RATE_LIMIT and CCP_LOGIN_RATE_WINDOW_MS", () => {
    const config = loadServerConfig(
      { CCP_LOGIN_RATE_LIMIT: "3", CCP_LOGIN_RATE_WINDOW_MS: "60000" },
      { dbPath: ":memory:" },
    );
    expect(config.rateLimit.loginMaxPerWindow).toBe(3);
    expect(config.rateLimit.loginWindowMs).toBe(60_000);
  });

  it("defaults to 10 attempts per 5 minutes and rejects invalid values", () => {
    const defaults = loadServerConfig({}, { dbPath: ":memory:" });
    expect(defaults.rateLimit.loginMaxPerWindow).toBe(10);
    expect(defaults.rateLimit.loginWindowMs).toBe(300_000);
    expect(() => loadServerConfig({ CCP_LOGIN_RATE_LIMIT: "0" }, { dbPath: ":memory:" })).toThrow(
      /CCP_LOGIN_RATE_LIMIT/,
    );
    expect(() =>
      loadServerConfig({ CCP_LOGIN_RATE_WINDOW_MS: "abc" }, { dbPath: ":memory:" }),
    ).toThrow(/CCP_LOGIN_RATE_WINDOW_MS/);
  });
});
