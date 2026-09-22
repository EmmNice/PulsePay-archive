/**
 * WebAuthn / Passkey authorisation of the transaction PIN — the web equivalent
 * of `biometricPin.ts`'s mobile Face ID / fingerprint flow.
 *
 * ## Why this exists, and why it is a SEPARATE thing from a passkey login
 *
 * This module is not "sign in with a passkey". PulsePay has no passkey-based
 * LOGIN at all; the password remains the only way in on web. What this adds is
 * a passkey/security-key STEP-UP for the transaction PIN — the same relationship
 * `biometricPin.ts` documents on mobile between Face ID and the 4-digit PIN:
 *
 *   "Is this the enrolled browser/device" (a passkey answers this)
 *       is a DIFFERENT question from
 *   "Does the person at the keyboard right now intend to move this money"
 *       (the transaction PIN answers this).
 *
 * Conflating them would mean a browser profile logged in once could authorise
 * unlimited transfers without the PIN ever being asked again. So: a passkey
 * assertion here produces exactly the same thing a mobile biometric produces —
 * a single-use, scoped, 90-second grant that a debit accepts as an ALTERNATIVE
 * to the PIN, verified by the identical `pinGate.checkPinForDebit` used
 * everywhere else, after the lockout and after the "no PIN configured" refusal.
 *
 * ## Registration requires the current PIN, exactly like mobile
 *
 * `biometricPin.ts`'s enrolment reasoning applies unchanged: a shortcut to the
 * PIN has to be created by someone who already knows it. Registering a passkey
 * here runs through `checkPinForDebit` first — lockout and attempt-counting
 * included — so this is not a second, gentler PIN-checking path.
 *
 * ## One credential per account, not a table
 *
 * The CBN one-account-one-device rule already limits the mobile side to one
 * bound device; the equivalent constraint on web is one registered passkey.
 * Registering a new one replaces the previous one outright — the same decision
 * `issueBiometricToken` and `issueTxnBiometricToken` make, for the same reason:
 * a second live credential nobody remembers exists is a liability, and a
 * customer who switches browsers or buys a new laptop re-registers, exactly as
 * they would re-enrol Face ID on a new phone.
 */
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type VerifiedRegistrationResponse,
  type VerifiedAuthenticationResponse,
} from "@simplewebauthn/server";
import type {
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db.js";
import { isProduction } from "./env.js";

/**
 * The Relying Party identity. `rpID` must be the bare domain the browser sees
 * in its address bar with no scheme or port — WebAuthn binds credentials to
 * this string and a mismatch is a silent, total verification failure, not a
 * clear error.
 *
 * Configurable via env because the customer-facing app and the admin console
 * are served from different hosts (`pulsepay.com.ng` vs `admin.pulsepay.com.ng`
 * — see vite.config.ts's `APP_TARGET`), and a passkey registered against one
 * host's rpID will not verify against the other's. This module is wired only
 * into the customer app's routes, so the default is that host.
 */
const RP_ID = process.env.WEBAUTHN_RP_ID || (isProduction ? "pulsepay.com.ng" : "localhost");
const RP_NAME = "PulsePay";
const ORIGIN =
  process.env.WEBAUTHN_ORIGIN || (isProduction ? "https://pulsepay.com.ng" : "http://localhost:5173");

/**
 * What a grant may authorise. Kept as a literal, separately-declared union
 * rather than importing `TxnBiometricScope` from `biometricPin.ts` — the two
 * are conceptually the same idea on two different transports, but importing
 * one into the other would make a change to mobile's scopes silently ripple
 * into web's, when in practice a new web-only action and a new mobile-only
 * action are exactly as likely as a shared one.
 */
// Kept identical to TXN_BIOMETRIC_SCOPES in biometricPin.ts — see the note there on why
// `card_withdraw` is its own scope rather than part of `card_fund` or `transfer`.
export const WEBAUTHN_SCOPES = ["transfer", "card_fund", "card_withdraw", "card_create", "card_reveal", "card_terminate", "voucher_purchase", "voucher_reveal"] as const;
export type WebauthnScope = (typeof WEBAUTHN_SCOPES)[number];

export function isWebauthnScope(value: unknown): value is WebauthnScope {
  return typeof value === "string" && (WEBAUTHN_SCOPES as readonly string[]).includes(value);
}

/** 90 seconds — identical to the mobile biometric grant. See biometricPin.ts for why. */
export const WEBAUTHN_GRANT_TTL_MS = 90 * 1000;

/* ── Registration ────────────────────────────────────────────────────────── */

/**
 * Step 1: options for the browser's `startRegistration()`.
 *
 * `excludeCredentials` names the account's own existing credential (if any) so
 * the browser will not offer to register the same authenticator twice — not a
 * security control, a UX one; the actual one-credential-per-account rule is
 * enforced by `completeRegistration` overwriting unconditionally.
 */
export async function beginRegistration(
  userId: string,
  userEmail: string,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const [existing] = await db
    .select({ webauthnCredentialId: users.webauthnCredentialId })
    .from(users)
    .where(eq(users.id, userId));

  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: RP_ID,
    userID: new TextEncoder().encode(userId),
    userName: userEmail,
    attestationType: "none",
    excludeCredentials: existing?.webauthnCredentialId
      ? [{ id: existing.webauthnCredentialId }]
      : [],
    authenticatorSelection: {
      // "preferred", not "required" — a security key with no local biometric
      // still satisfies this feature's threat model (possession of the
      // registered device), and "required" would refuse customers whose
      // hardware has no built-in verification prompt.
      userVerification: "preferred",
      residentKey: "preferred",
    },
  });
}

export type RegistrationCompletion =
  | { ok: true; deviceLabel: string | null }
  | { ok: false; reason: "verification_failed" | "no_credential" };

/**
 * Step 2: verify the browser's response and store the credential.
 *
 * `expectedChallenge` is the value `beginRegistration` returned — the caller
 * (the route) is responsible for round-tripping it through the session,
 * because that is where a CSRF-relevant piece of per-request state belongs,
 * not inside this module.
 */
export async function completeRegistration(
  userId: string,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
  deviceLabel: string | null,
): Promise<RegistrationCompletion> {
  let verification: VerifiedRegistrationResponse;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
    });
  } catch {
    return { ok: false, reason: "verification_failed" };
  }

  if (!verification.verified || !verification.registrationInfo) {
    return { ok: false, reason: "verification_failed" };
  }

  const { credential } = verification.registrationInfo;
  if (!credential) return { ok: false, reason: "no_credential" };

  await db
    .update(users)
    .set({
      webauthnCredentialId: credential.id,
      webauthnPublicKey: Buffer.from(credential.publicKey).toString("base64url"),
      webauthnCounter: credential.counter,
      webauthnDeviceLabel: deviceLabel,
      webauthnRegisteredAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));

  return { ok: true, deviceLabel };
}

/** Remove the registered passkey. Deliberately takes no PIN — see security.tsx's mobile equivalent for the reasoning: turning a shortcut off must never be harder than turning it on. */
export async function revokeWebauthnCredential(userId: string, now: Date = new Date()): Promise<void> {
  await db
    .update(users)
    .set({
      webauthnCredentialId: null,
      webauthnPublicKey: null,
      webauthnCounter: 0,
      webauthnDeviceLabel: null,
      webauthnRegisteredAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

export async function webauthnEnrolmentStatus(
  userId: string,
): Promise<{ enrolled: boolean; deviceLabel: string | null; registeredAt: Date | null }> {
  const [row] = await db
    .select({
      webauthnCredentialId: users.webauthnCredentialId,
      webauthnDeviceLabel: users.webauthnDeviceLabel,
      webauthnRegisteredAt: users.webauthnRegisteredAt,
    })
    .from(users)
    .where(eq(users.id, userId));

  const enrolled = !!row?.webauthnCredentialId;
  return {
    enrolled,
    deviceLabel: enrolled ? (row?.webauthnDeviceLabel ?? null) : null,
    registeredAt: enrolled ? (row?.webauthnRegisteredAt ?? null) : null,
  };
}

/* ── Authorisation (the step-up) ─────────────────────────────────────────── */

/**
 * Step 1: options for the browser's `startAuthentication()`.
 *
 * Returns null when nothing is enrolled — the caller's response to that is
 * identical to every other "not enrolled" case elsewhere in this codebase:
 * fall back to the PIN pad without treating it as an error.
 */
export async function beginAuthorization(
  userId: string,
): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
  const [row] = await db
    .select({ webauthnCredentialId: users.webauthnCredentialId })
    .from(users)
    .where(eq(users.id, userId));

  if (!row?.webauthnCredentialId) return null;

  return generateAuthenticationOptions({
    rpID: RP_ID,
    userVerification: "preferred",
    allowCredentials: [{ id: row.webauthnCredentialId }],
  });
}

export type AuthorizationCompletion =
  | { ok: true }
  /*
   * One shape for every failure, matching `biometricPin.ts`'s
   * `TxnBiometricRedemption` and the reasoning behind it: telling "no
   * credential" apart from "signature invalid" apart from "counter went
   * backwards" would hand a caller diagnostic information about which part of
   * a forgery attempt was wrong, and a legitimate browser's correct response to
   * any of them is identical — fall back to the PIN.
   */
  | { ok: false; reason: "not_enrolled" | "verification_failed" | "counter_regressed" };

/**
 * Step 2: verify the browser's assertion.
 *
 * Does NOT mint the grant — that is the caller's job (the route), which also
 * has the session to mint it into. This function answers exactly one question:
 * did the credential registered for this account produce this assertion.
 */
export async function completeAuthorization(
  userId: string,
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
): Promise<AuthorizationCompletion> {
  const [row] = await db
    .select({
      webauthnCredentialId: users.webauthnCredentialId,
      webauthnPublicKey: users.webauthnPublicKey,
      webauthnCounter: users.webauthnCounter,
    })
    .from(users)
    .where(eq(users.id, userId));

  if (!row?.webauthnCredentialId || !row.webauthnPublicKey) {
    return { ok: false, reason: "not_enrolled" };
  }

  let verification: VerifiedAuthenticationResponse;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: {
        id: row.webauthnCredentialId,
        publicKey: Buffer.from(row.webauthnPublicKey, "base64url"),
        counter: row.webauthnCounter ?? 0,
      },
    });
  } catch {
    return { ok: false, reason: "verification_failed" };
  }

  if (!verification.verified) return { ok: false, reason: "verification_failed" };

  /*
   * The signature counter must not go backwards or repeat.
   *
   * `verifyAuthenticationResponse` already checks this against the counter WE
   * PASSED IN and throws/returns unverified on a regression for authenticators
   * that implement counters meaningfully. This is defence in depth for the
   * write-back below: if verification somehow reported success with a
   * non-increasing counter (a bug in this module, not in the library), the
   * stored value must never move backwards, because that is the signal a
   * cloned authenticator produces.
   */
  const newCounter = verification.authenticationInfo.newCounter;
  if (newCounter < (row.webauthnCounter ?? 0)) {
    return { ok: false, reason: "counter_regressed" };
  }

  await db
    .update(users)
    .set({ webauthnCounter: newCounter, updatedAt: new Date() })
    .where(eq(users.id, userId));

  return { ok: true };
}

/* ── The grant ───────────────────────────────────────────────────────────── */

/*
 * Deliberately identical in shape to biometricPin.ts's grant: pure with
 * respect to the database, taking a plain object standing in for `req.session`
 * so the whole authorise-then-spend sequence is testable — including replay,
 * wrong scope, and expiry — without an HTTP server.
 */

export interface WebauthnGrantRecord {
  hash: string;
  scope: WebauthnScope;
  expiresAt: number;
}

export interface WebauthnGrantHolder {
  webauthnGrant?: WebauthnGrantRecord | null;
}

export function hashWebauthnGrant(nonce: string): string {
  return createHash("sha256").update(nonce, "utf8").digest("hex");
}

function safeHashEquals(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

/** Mint a grant into the session, replacing any previous one. */
export function issueWebauthnGrant(
  session: WebauthnGrantHolder,
  scope: WebauthnScope,
  now: Date = new Date(),
): { nonce: string; expiresAt: Date } {
  const nonce = randomBytes(32).toString("hex");
  const expiresAt = new Date(now.getTime() + WEBAUTHN_GRANT_TTL_MS);
  session.webauthnGrant = { hash: hashWebauthnGrant(nonce), scope, expiresAt: expiresAt.getTime() };
  return { nonce, expiresAt };
}

export type WebauthnGrantConsumption =
  | { ok: true; scope: WebauthnScope }
  | { ok: false; reason: "absent" | "expired" | "mismatch" | "scope" };

/**
 * Spend a grant. Always clears it, on success and on every failure — the same
 * single-attempt-then-gone property `consumeTxnBiometricGrant` has, and for the
 * identical reason: a wrong nonce against a live grant gets exactly one try.
 */
export function consumeWebauthnGrant(
  session: WebauthnGrantHolder | undefined,
  presentedNonce: unknown,
  requiredScope: WebauthnScope,
  now: Date = new Date(),
): WebauthnGrantConsumption {
  const record = session?.webauthnGrant ?? null;
  if (session) session.webauthnGrant = null;

  if (!record || !record.hash) return { ok: false, reason: "absent" };

  const nonce = typeof presentedNonce === "string" ? presentedNonce.trim() : "";
  if (!nonce) return { ok: false, reason: "absent" };

  if (record.expiresAt <= now.getTime()) return { ok: false, reason: "expired" };
  if (!safeHashEquals(record.hash, hashWebauthnGrant(nonce))) return { ok: false, reason: "mismatch" };
  if (record.scope !== requiredScope) return { ok: false, reason: "scope" };

  return { ok: true, scope: record.scope };
}
