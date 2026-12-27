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

/** Device credential format: `ccp_<random>`; only the SHA-256 hash is stored server-side. */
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
