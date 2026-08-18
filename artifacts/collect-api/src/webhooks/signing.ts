/**
 * Outbound webhook signing.
 *
 * A merchant needs to prove a delivery came from us and not from anyone who found their
 * endpoint URL. We sign, they verify. The scheme is the one we could not get from
 * Flutterwave for the INBOUND direction (`FLW-WEBHOOK-SIG`), so here — where we are the
 * signer — we define it precisely and document it for merchants.
 *
 * THE SIGNATURE COVERS A TIMESTAMP AND THE RAW BODY
 *
 *   `signaturePayload = "${timestamp}.${rawBody}"`, and the signature is
 *   `HMAC-SHA256(secret, signaturePayload)` hex-encoded. Two decisions matter:
 *
 *   · The RAW body, byte for byte, not a re-serialisation. A merchant verifies against
 *     the exact bytes we sent, so we must sign the exact bytes we send. This is the same
 *     lesson the inbound side taught: `JSON.stringify` of a parsed body is a different
 *     byte sequence, and a signature over it silently fails to verify.
 *
 *   · The timestamp is INSIDE the signed payload, not merely a header a caller could
 *     edit. A merchant checks the timestamp is recent and rejects an old one, which
 *     bounds the window in which a captured-and-replayed delivery is accepted. If the
 *     timestamp were unsigned, an attacker could refresh it and replay forever.
 *
 * WHY WE PUBLISH A VERIFY FUNCTION
 *
 *   `verifyWebhookSignature` is exported so our own tests exercise the exact check a
 *   merchant will run, and so the documentation can point at real code rather than
 *   prose. A signing scheme nobody has verified against is a scheme with an even chance
 *   of an off-by-one that only shows up in production.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** The header names a merchant reads. Documented, stable, provider-neutral. */
export const SIGNATURE_HEADER = "x-pulsepay-signature";
export const TIMESTAMP_HEADER = "x-pulsepay-timestamp";
export const EVENT_ID_HEADER = "x-pulsepay-event-id";
export const EVENT_TYPE_HEADER = "x-pulsepay-event-type";

/** The signature scheme version, so it can change without silently breaking verifiers. */
export const SIGNATURE_VERSION = "v1";

export interface SignedDelivery {
  readonly headers: Readonly<Record<string, string>>;
  /** The exact bytes to send. Signing and sending MUST use this same string. */
  readonly body: string;
}

/**
 * Sign a delivery.
 *
 * `timestampSeconds` is passed in rather than read from a clock here, so signing is
 * deterministic in a test and so a caller cannot accidentally sign with one time and
 * send with another.
 */
export function signWebhook(params: {
  readonly secret: string;
  readonly body: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly timestampSeconds: number;
}): SignedDelivery {
  const signature = computeSignature(params.secret, params.timestampSeconds, params.body);
  return {
    body: params.body,
    headers: {
      "content-type": "application/json",
      [TIMESTAMP_HEADER]: String(params.timestampSeconds),
      // Prefixed with the version and the scheme, so a verifier knows how to read it and
      // a future v2 can coexist during a rotation.
      [SIGNATURE_HEADER]: `${SIGNATURE_VERSION},t=${params.timestampSeconds},s=${signature}`,
      [EVENT_ID_HEADER]: params.eventId,
      [EVENT_TYPE_HEADER]: params.eventType,
    },
  };
}

function computeSignature(secret: string, timestampSeconds: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestampSeconds}.${body}`).digest("hex");
}

export type VerifyResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: "malformed" | "stale" | "mismatch" };

/**
 * Verify a signature, exactly as a merchant would.
 *
 * `toleranceSeconds` bounds replay: a delivery whose timestamp is older than the
 * tolerance is rejected even if the HMAC is correct, because a correct signature over an
 * old timestamp is what a replay looks like. The comparison is timing-safe, so a
 * near-miss signature does not leak how many leading bytes matched.
 */
export function verifyWebhookSignature(params: {
  readonly secret: string;
  readonly body: string;
  readonly signatureHeader: string;
  readonly nowSeconds: number;
  readonly toleranceSeconds?: number;
}): VerifyResult {
  const tolerance = params.toleranceSeconds ?? 300;

  const parts = new Map<string, string>();
  for (const segment of params.signatureHeader.split(",")) {
    const eq = segment.indexOf("=");
    if (eq === -1) continue;
    parts.set(segment.slice(0, eq).trim(), segment.slice(eq + 1).trim());
  }

  const timestamp = Number(parts.get("t"));
  const provided = parts.get("s");
  if (!Number.isFinite(timestamp) || !provided) return { valid: false, reason: "malformed" };

  // Timestamp before signature: an old delivery is refused regardless of its HMAC, which
  // is the whole point of putting the timestamp under the signature.
  if (Math.abs(params.nowSeconds - timestamp) > tolerance) return { valid: false, reason: "stale" };

  const expected = computeSignature(params.secret, timestamp, params.body);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  // A length check first, because timingSafeEqual throws on a length mismatch and that
  // throw would itself leak the length.
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { valid: false, reason: "mismatch" };

  return { valid: true };
}

/**
 * A fresh signing secret.
 *
 * `whsec_` prefix so a leaked secret in a log or a screenshot is recognisable as a
 * webhook signing secret rather than an opaque token, and can be traced and rotated.
 */
export function newSigningSecret(randomHex: string): string {
  return `whsec_${randomHex}`;
}
