/**
 * WebAuthn/FIDO2 as the admin console's second factor.
 *
 * ── Why not reuse webauthn.ts ───────────────────────────────────────────────────
 *
 * That module exists and works, but three of its decisions are wrong for admin login
 * and right for the customer app:
 *
 *  1. It stores ONE credential, on the users row, and `completeRegistration` overwrites
 *     it unconditionally. For a customer that is a deliberate simplification. For an
 *     administrator it is a lockout waiting to happen: registering a laptop's passkey
 *     silently destroys the YubiKey, and a lost device means no way in. Admins need
 *     several credentials, which needs a table.
 *  2. Its Relying Party ID is the customer host. WebAuthn binds a credential to that
 *     string, and the admin console is served from a different host — a passkey
 *     registered against one will not verify against the other, silently.
 *  3. Its challenge is round-tripped through the caller's session. At LOGIN time there
 *     is no admin session yet, and the API runs multiple replicas, so the challenge has
 *     to survive both a different process and a restart. That means storing it.
 *
 * ── Why the challenge is single-use and stored server-side ─────────────────────
 *
 * A WebAuthn challenge is the entire replay defence. If the same challenge can be
 * presented twice, a captured assertion is reusable, and the ceremony proves only that
 * the authenticator existed at some point in the past. `takeChallenge` consumes it.
 *
 * ── Why enrolling makes OTP stop working for that admin ────────────────────────
 *
 * "No SMS OTP as primary" is not satisfied by adding passkeys alongside OTP: an attacker
 * with a stolen password simply chooses OTP, and the phishable factor remains the real
 * one. So the policy is: an administrator who holds a passkey MUST use it, and the OTP
 * routes refuse them. See `adminSecondFactorPolicy`.
 */

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type VerifiedAuthenticationResponse,
  type VerifiedRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isProduction } from "./env.js";

/**
 * The admin console's Relying Party identity.
 *
 * Separate environment variables from the customer app's, because they are different
 * hosts and sharing one value would mean whichever app was configured last worked and
 * the other failed verification with no useful error.
 */
/*
 * The admin console's production home is `staff.pulsepay.com.ng` (Cloudflare Pages).
 * WebAuthn binds a credential to an exact RP ID + origin, so these must name the host the
 * console is actually served from — a mismatch makes the second factor fail with an opaque
 * browser error, not a useful one. Still env-overridable: set ADMIN_WEBAUTHN_RP_ID /
 * ADMIN_WEBAUTHN_ORIGIN if the console moves again (e.g. back to `admin.`), and note that a
 * passkey enrolled under one RP ID does NOT verify under another — moving hosts means
 * re-enrolling.
 */
export const ADMIN_RP_ID =
  process.env.ADMIN_WEBAUTHN_RP_ID || (isProduction ? "staff.pulsepay.com.ng" : "localhost");
export const ADMIN_RP_NAME = "PulsePay Admin";
export const ADMIN_ORIGIN =
  process.env.ADMIN_WEBAUTHN_ORIGIN ||
  (isProduction ? "https://staff.pulsepay.com.ng" : "http://localhost:5173");

/**
 * Five minutes. Long enough to find a security key in a drawer, short enough that a
 * challenge captured from a browser's memory is worthless by the time it is used.
 */
export const ADMIN_CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type AdminChallengePurpose = "register" | "authenticate";

export interface AdminCredentialRecord {
  id: number;
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  deviceLabel: string | null;
  createdAt: Date | string | null;
  lastUsedAt: Date | string | null;
}

export interface AdminWebauthnStore {
  listCredentials(userId: string): Promise<AdminCredentialRecord[]>;
  findCredential(userId: string, credentialId: string): Promise<AdminCredentialRecord | null>;
  insertCredential(input: {
    userId: string;
    credentialId: string;
    publicKey: string;
    counter: number;
    deviceLabel: string | null;
    createdAt: Date;
  }): Promise<number>;
  touchCredential(id: number, counter: number, now: Date): Promise<void>;
  revokeCredential(userId: string, id: number, now: Date): Promise<boolean>;
  saveChallenge(input: {
    userId: string;
    purpose: AdminChallengePurpose;
    challenge: string;
    expiresAt: Date;
  }): Promise<void>;
  /** Consume the stored challenge. Returns null when absent, spent or expired. */
  takeChallenge(userId: string, purpose: AdminChallengePurpose, now: Date): Promise<string | null>;
}

/**
 * Which second factor this administrator must use.
 *
 * Pure, and the single place the rule lives, because it is consulted from three
 * directions — the OTP send route, the OTP verify route, and the console's own
 * description of what the operator should expect.
 */
export function adminSecondFactorPolicy(input: {
  hasPasskey: boolean;
  enforcementOn: boolean;
}): "passkey" | "otp" | "enrolment_required" {
  /*
   * A passkey holder is passkey-only, whether or not enforcement is switched on. Leaving
   * OTP available to them would mean the strongest factor is optional and the phishable
   * one is still the way in — an attacker chooses, not the operator.
   */
  if (input.hasPasskey) return "passkey";
  /*
   * No passkey and enforcement on: this administrator cannot complete a second factor at
   * all and must enrol first. Deliberately NOT a silent fallback to OTP — that would make
   * the enforcement setting decorative, which is the failure mode this whole change
   * exists to remove.
   */
  if (input.enforcementOn) return "enrolment_required";
  return "otp";
}

/** Trim a user-supplied device name to something safe to store and display. */
export function sanitiseDeviceLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
  return cleaned.length > 0 ? cleaned : null;
}

export interface AdminWebauthnDeps {
  store: AdminWebauthnStore;
  now?(): Date;
}

export type AdminRegistrationResult =
  | { ok: true; credentialId: string; deviceLabel: string | null }
  | { ok: false; reason: "no_challenge" | "verification_failed" | "already_registered" };

export type AdminAuthenticationResult =
  | { ok: true; credentialId: string; deviceLabel: string | null }
  | { ok: false; reason: "no_challenge" | "no_credentials" | "unknown_credential" | "verification_failed" | "counter_regressed" };

export function createAdminWebauthnService(deps: AdminWebauthnDeps) {
  const now = () => deps.now?.() ?? new Date();

  return {
    async listCredentials(userId: string) {
      const rows = await deps.store.listCredentials(userId);
      // The public key and counter are never returned: the console needs to know which
      // devices exist, not the material that verifies them.
      return rows.map((r) => ({
        id: r.id,
        deviceLabel: r.deviceLabel,
        createdAt: r.createdAt,
        lastUsedAt: r.lastUsedAt,
      }));
    },

    async hasPasskey(userId: string): Promise<boolean> {
      const rows = await deps.store.listCredentials(userId);
      return rows.length > 0;
    },

    async beginRegistration(userId: string, userEmail: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
      const existing = await deps.store.listCredentials(userId);
      const options = await generateRegistrationOptions({
        rpName: ADMIN_RP_NAME,
        rpID: ADMIN_RP_ID,
        userID: new TextEncoder().encode(userId),
        userName: userEmail,
        attestationType: "none",
        // Names the credentials already registered so the browser will not offer to
        // enrol the same authenticator twice.
        excludeCredentials: existing.map((c) => ({ id: c.credentialId })),
        authenticatorSelection: {
          /*
           * "required", unlike the customer app's "preferred". An administrator's
           * authenticator must prove a person is present — a bare possession factor is
           * what makes a stolen, plugged-in security key sufficient on its own.
           */
          userVerification: "required",
          residentKey: "preferred",
        },
      });
      await deps.store.saveChallenge({
        userId,
        purpose: "register",
        challenge: options.challenge,
        expiresAt: new Date(now().getTime() + ADMIN_CHALLENGE_TTL_MS),
      });
      return options;
    },

    async completeRegistration(
      userId: string,
      response: RegistrationResponseJSON,
      deviceLabel: unknown,
    ): Promise<AdminRegistrationResult> {
      const expectedChallenge = await deps.store.takeChallenge(userId, "register", now());
      if (!expectedChallenge) return { ok: false, reason: "no_challenge" };

      let verification: VerifiedRegistrationResponse;
      try {
        verification = await verifyRegistrationResponse({
          response,
          expectedChallenge,
          expectedOrigin: ADMIN_ORIGIN,
          expectedRPID: ADMIN_RP_ID,
          requireUserVerification: true,
        });
      } catch {
        return { ok: false, reason: "verification_failed" };
      }
      if (!verification.verified || !verification.registrationInfo?.credential) {
        return { ok: false, reason: "verification_failed" };
      }

      const { credential } = verification.registrationInfo;
      // Re-registering the same authenticator would otherwise create a duplicate row
      // whose counter is behind the real one, and every later assertion would look like
      // a clone.
      const clash = await deps.store.findCredential(userId, credential.id);
      if (clash) return { ok: false, reason: "already_registered" };

      const label = sanitiseDeviceLabel(deviceLabel);
      await deps.store.insertCredential({
        userId,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString("base64url"),
        counter: credential.counter,
        deviceLabel: label,
        createdAt: now(),
      });
      return { ok: true, credentialId: credential.id, deviceLabel: label };
    },

    async beginAuthentication(userId: string): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
      const credentials = await deps.store.listCredentials(userId);
      if (credentials.length === 0) return null;
      const options = await generateAuthenticationOptions({
        rpID: ADMIN_RP_ID,
        userVerification: "required",
        allowCredentials: credentials.map((c) => ({ id: c.credentialId })),
      });
      await deps.store.saveChallenge({
        userId,
        purpose: "authenticate",
        challenge: options.challenge,
        expiresAt: new Date(now().getTime() + ADMIN_CHALLENGE_TTL_MS),
      });
      return options;
    },

    async completeAuthentication(
      userId: string,
      response: AuthenticationResponseJSON,
    ): Promise<AdminAuthenticationResult> {
      const expectedChallenge = await deps.store.takeChallenge(userId, "authenticate", now());
      if (!expectedChallenge) return { ok: false, reason: "no_challenge" };

      const credentials = await deps.store.listCredentials(userId);
      if (credentials.length === 0) return { ok: false, reason: "no_credentials" };

      // The assertion names which credential signed it; verifying against the wrong
      // one's public key would fail for the wrong reason.
      const match = credentials.find((c) => c.credentialId === response.id);
      if (!match) return { ok: false, reason: "unknown_credential" };

      let verification: VerifiedAuthenticationResponse;
      try {
        verification = await verifyAuthenticationResponse({
          response,
          expectedChallenge,
          expectedOrigin: ADMIN_ORIGIN,
          expectedRPID: ADMIN_RP_ID,
          requireUserVerification: true,
          credential: {
            id: match.credentialId,
            publicKey: new Uint8Array(Buffer.from(match.publicKey, "base64url")),
            counter: match.counter,
          },
        });
      } catch {
        return { ok: false, reason: "verification_failed" };
      }
      if (!verification.verified) return { ok: false, reason: "verification_failed" };

      /*
       * A counter that did not advance is the signature of a cloned authenticator. Some
       * platform passkeys legitimately report 0 forever, so only a REGRESSION is
       * refused, not equality at zero.
       */
      const newCounter = verification.authenticationInfo.newCounter;
      if (match.counter > 0 && newCounter <= match.counter) {
        return { ok: false, reason: "counter_regressed" };
      }

      await deps.store.touchCredential(match.id, newCounter, now());
      return { ok: true, credentialId: match.credentialId, deviceLabel: match.deviceLabel };
    },

    /**
     * Remove a credential.
     *
     * Refusing to remove the LAST one is a deliberate lockout guard: with enforcement on
     * and no passkey, that administrator cannot complete a second factor by any route.
     * The caller decides whether enforcement is on; this method only reports the count.
     */
    async revokeCredential(userId: string, id: number): Promise<{ ok: boolean; remaining: number }> {
      const ok = await deps.store.revokeCredential(userId, id, now());
      const remaining = (await deps.store.listCredentials(userId)).length;
      return { ok, remaining };
    },
  };
}

export type AdminWebauthnService = ReturnType<typeof createAdminWebauthnService>;
