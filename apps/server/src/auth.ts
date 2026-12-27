import crypto from "node:crypto";
import type { AuditActorType, AuditOutcome } from "@ccp/shared-types";

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

// ---------------------------------------------------------------------------
// Account password hashing (scrypt) and session tokens
// ---------------------------------------------------------------------------

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;

/** Hashes a password with a per-password random salt. Format: `scrypt$N$r$p$salt$hash`. */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return [
    "scrypt",
    SCRYPT_PARAMS.N,
    SCRYPT_PARAMS.r,
    SCRYPT_PARAMS.p,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

/** Constant-time verification of a password against a stored `scrypt$...` hash. */
export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  // Only accept the parameters this server generates; never let a stored row
  // request unbounded scrypt work or memory.
  if (n !== SCRYPT_PARAMS.N || r !== SCRYPT_PARAMS.r || p !== SCRYPT_PARAMS.p) return false;
  try {
    const salt = Buffer.from(parts[4]!, "base64url");
    const expected = Buffer.from(parts[5]!, "base64url");
    if (salt.length < 8 || expected.length !== SCRYPT_KEYLEN) return false;
    const actual = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Fixed valid-format hash used to keep failed logins for unknown users roughly constant-time. */
export const DUMMY_PASSWORD_HASH = hashPassword("dummy-password-for-timing-only");

/** Admin website session token: `ccp_sess_<random>`; only its SHA-256 hash is stored. */
export function generateAccountSessionToken(): string {
  return `ccp_sess_${randomToken(32)}`;
}

export function hashAccountSessionToken(token: string): string {
  return sha256Hex(`session:${token}`);
}

export function generateDeviceCredential(): string {
  return `ccp_${randomToken(32)}`;
}

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // excludes ambiguous 0/O, 1/I

export function generatePairingCode(): string {
  const bytes = crypto.randomBytes(10);
  let raw = "";
  for (let i = 0; i < bytes.length; i++) {
    raw += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
  }
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

export function normalizePairingCode(code: string): string {
  return code
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "");
}

export function hashPairingCode(code: string): string {
  return sha256Hex(`pairing:${normalizePairingCode(code)}`);
}

export type AuditInput = {
  actorType: AuditActorType;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: AuditOutcome;
  details?: Record<string, unknown>;
};

export type AuditSink = {
  record(event: AuditInput): void;
  list(limit?: number): import("@ccp/shared-types").AuditEvent[];
  purgeBefore(cutoffIso: string): number;
};
