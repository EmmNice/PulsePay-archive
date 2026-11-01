import crypto from "node:crypto";

import { isProduction } from "../env";
import { PRODUCT_SCOPE } from "./identityConfig";

/**
 * Keyed blind index for identity numbers: HMAC-SHA256 over `<product>:<type>:<digits>` with
 * `IDENTITY_INDEX_KEY`. Deterministic, so duplicate BVNs match on equality; keyed, so the small
 * 11-digit space cannot be brute-forced from a database dump. Uses its own key, separate from
 * `KYC_ENCRYPTION_KEY`, so rotating or leaking one does not affect the other.
 */

export type IdentityNumberType = "BVN" | "NIN";

let warned = false;

function indexKey(): Buffer | null {
  const hex = (process.env.IDENTITY_INDEX_KEY ?? "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return Buffer.from(hex, "hex");
  if (isProduction) {
    // Fail closed for this feature only: no index means no duplicate detection, reported by
    // readiness, but onboarding is never blocked over it.
    if (!warned) {
      console.error(
        "[IdentityVault] IDENTITY_INDEX_KEY is not set to 64 hex characters. Duplicate-identity " +
          "detection is DISABLED until it is. No identity data is written with a fallback key.",
      );
      warned = true;
    }
    return null;
  }
  const fallback = Buffer.alloc(32);
  Buffer.from("pulsepay_dev_identity_index_key").copy(fallback);
  return fallback;
}

export function identityIndexConfigured(): boolean {
  return /^[0-9a-fA-F]{64}$/.test((process.env.IDENTITY_INDEX_KEY ?? "").trim());
}

export function normaliseIdentityNumber(value: string | null | undefined): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 11 ? digits : null;
}

export function blindIndex(type: IdentityNumberType, value: string | null | undefined): string | null {
  const digits = normaliseIdentityNumber(value);
  if (!digits) return null;
  const key = indexKey();
  if (!key) return null;
  return crypto.createHmac("sha256", key).update(`${PRODUCT_SCOPE}:${type}:${digits}`).digest("hex");
}

export function last4(value: string | null | undefined): string | null {
  const digits = normaliseIdentityNumber(value);
  return digits ? digits.slice(-4) : null;
}

export function maskIdentityNumber(lastFour: string | null | undefined): string | null {
  if (!lastFour) return null;
  return `•••••••${lastFour}`;
}

/** Random opaque identifier for a provider subject. Never derived from the PulsePay user id. */
export function newProviderSubjectId(): string {
  return `pp_${crypto.randomBytes(16).toString("hex")}`;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
