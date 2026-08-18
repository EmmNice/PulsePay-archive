/**
 * Time-based one-time passwords, RFC 6238 (over RFC 4226 HOTP).
 *
 * WHY IMPLEMENTED RATHER THAN TAKEN FROM A LIBRARY
 *
 *   RFC 6238 publishes official test vectors. Implementing it against those
 *   vectors gives direct evidence of correctness for the exact code that runs in
 *   production, which is stronger than trusting that a dependency is correct and
 *   stays correct. It is also about sixty lines, has no configuration surface, and
 *   removes a package from the supply chain of an authentication path.
 *
 * REPLAY PREVENTION IS THE CALLER'S JOB, AND IS NOT OPTIONAL
 *
 *   A TOTP code is valid for its whole 30-second step, plus whatever skew
 *   allowance is granted either side. Verification alone therefore permits replay
 *   within that window: a code read over someone's shoulder, or captured from a
 *   phishing page, works again seconds later.
 *
 *   `verifyTotp` returns the time-step it matched, and the caller must persist it
 *   and refuse anything at or below the last accepted step
 *   (`business_users.mfa_last_step`). That makes each code single-use. The
 *   `lastAcceptedStep` option enforces it here as well, so a caller that forgets
 *   still gets the check as long as it passes the stored value.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { base32Decode, base32Encode } from "./base32.js";

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

export interface TotpOptions {
  /** Seconds per step. 30 is the near-universal default and what apps assume. */
  readonly period?: number;
  readonly digits?: number;
  /**
   * SHA-1 by default.
   *
   * Not a weakness here: HMAC-SHA1 is not affected by the collision attacks that
   * make SHA-1 unsuitable for signatures, and it is what authenticator apps
   * actually implement. Choosing SHA-256 would be defensible cryptographically
   * and would silently fail for users of several popular apps.
   */
  readonly algorithm?: TotpAlgorithm;
}

export interface TotpVerifyOptions extends TotpOptions {
  /** Unix seconds. Injectable so the RFC vectors and skew cases are testable. */
  readonly now?: number;
  /**
   * Steps of tolerance either side of the current one.
   *
   * 1 means the previous, current and next step are accepted — about ±30
   * seconds. Enough for ordinary phone clock drift and for a user who starts
   * typing just before a rollover. Larger windows widen the replay surface for
   * no real usability gain.
   */
  readonly window?: number;
  /**
   * The last step this user already authenticated with.
   *
   * Anything at or below it is refused, which is what makes a code single-use.
   */
  readonly lastAcceptedStep?: number | null;
}

export type TotpFailureReason = "malformed" | "no_match" | "replayed";

export type TotpResult =
  | { readonly valid: true; readonly step: number }
  | { readonly valid: false; readonly reason: TotpFailureReason };

const DEFAULTS = { period: 30, digits: 6, algorithm: "sha1" as TotpAlgorithm };

/** A fresh 20-byte secret, base32-encoded. 160 bits is the RFC 4226 recommendation. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function stepFor(unixSeconds: number, period: number): number {
  return Math.floor(unixSeconds / period);
}

/** HOTP for a specific counter value, per RFC 4226 §5.3. */
function hotp(secret: Buffer, counter: number, digits: number, algorithm: TotpAlgorithm): string {
  // 8-byte big-endian counter. Written via BigInt so steps beyond 2^32 — which
  // the RFC's own 20000000000-second vector exceeds — are handled correctly
  // rather than silently truncated by 32-bit bitwise operations.
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac(algorithm, secret).update(buffer).digest();

  // Dynamic truncation: the low nibble of the LAST byte selects the offset. Using
  // digest.length - 1 rather than a hard-coded 19 keeps this correct for SHA-256
  // and SHA-512, whose digests are longer.
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!;

  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

/** The code for a given moment. Exposed mainly so tests can assert the RFC vectors. */
export function totpCode(
  secretBase32: string,
  options: TotpOptions & { readonly now?: number } = {},
): string {
  const period = options.period ?? DEFAULTS.period;
  const digits = options.digits ?? DEFAULTS.digits;
  const algorithm = options.algorithm ?? DEFAULTS.algorithm;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  return hotp(base32Decode(secretBase32), stepFor(now, period), digits, algorithm);
}

/**
 * Verify a submitted code.
 *
 * Returns the matched step on success so the caller can persist it for replay
 * prevention.
 */
export function verifyTotp(
  secretBase32: string,
  submitted: string,
  options: TotpVerifyOptions = {},
): TotpResult {
  const period = options.period ?? DEFAULTS.period;
  const digits = options.digits ?? DEFAULTS.digits;
  const algorithm = options.algorithm ?? DEFAULTS.algorithm;
  const window = options.window ?? 1;
  const now = options.now ?? Math.floor(Date.now() / 1000);

  // Strip the spaces apps display codes with; reject anything else. Checking the
  // shape first avoids doing HMAC work on obvious rubbish.
  const cleaned = submitted.replace(/\s/g, "");
  if (!new RegExp(`^\\d{${digits}}$`).test(cleaned)) {
    return { valid: false, reason: "malformed" };
  }

  const secret = base32Decode(secretBase32);
  const currentStep = stepFor(now, period);

  // Every candidate step is checked even after a match, so verification takes the
  // same time whether the code was right, wrong, or right at the edge of the
  // window. Returning early would leak which step matched through timing.
  let matchedStep: number | null = null;
  for (let offset = -window; offset <= window; offset++) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = hotp(secret, step, digits, algorithm);
    const equal = timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(cleaned, "utf8"));
    if (equal && matchedStep === null) matchedStep = step;
  }

  if (matchedStep === null) return { valid: false, reason: "no_match" };

  // Single-use enforcement. A correct code that has already been spent is a
  // replay, and is reported distinctly from a wrong code so the application can
  // treat it as a security event rather than a typo.
  const lastAccepted = options.lastAcceptedStep;
  if (lastAccepted != null && matchedStep <= lastAccepted) {
    return { valid: false, reason: "replayed" };
  }

  return { valid: true, step: matchedStep };
}

/**
 * The `otpauth://` URI an authenticator app scans.
 *
 * The label carries both issuer and account so a user with several PulsePay
 * accounts can tell the entries apart, which is what the Key URI format
 * recommends.
 */
export function otpauthUri(params: {
  readonly secretBase32: string;
  readonly issuer: string;
  readonly account: string;
  readonly period?: number;
  readonly digits?: number;
  readonly algorithm?: TotpAlgorithm;
}): string {
  const issuer = encodeURIComponent(params.issuer);
  const account = encodeURIComponent(params.account);
  const query = new URLSearchParams({
    secret: params.secretBase32,
    issuer: params.issuer,
    algorithm: (params.algorithm ?? DEFAULTS.algorithm).toUpperCase(),
    digits: String(params.digits ?? DEFAULTS.digits),
    period: String(params.period ?? DEFAULTS.period),
  });
  return `otpauth://totp/${issuer}:${account}?${query.toString()}`;
}
