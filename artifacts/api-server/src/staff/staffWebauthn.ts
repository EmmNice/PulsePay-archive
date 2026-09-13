/**
 * WebAuthn/FIDO2 as the staff console's second factor.
 *
 * A close parallel of `adminWebauthn.ts`, with one structural difference: every credential is keyed
 * by a `staff_accounts.id`, not a `users.id`. A staff member's passkeys live entirely inside the
 * staff identity, so the second factor — like the password and the session — shares nothing with
 * any customer account.
 *
 * The decisions carried over from the admin module, because they are right for any privileged
 * console:
 *   - several credentials per account (a laptop and a security key), which needs a table, so losing
 *     one device is an inconvenience rather than a lockout;
 *   - a Relying Party ID that names the host the console is actually served from;
 *   - the challenge stored server-side and consumed once, because at login there is no session to
 *     hold it, the API runs multiple replicas, and the challenge is the whole replay defence;
 *   - a passkey holder MUST use it — the OTP routes refuse them — so the strongest factor is not
 *     left optional beside a phishable one.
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

import { isProduction } from "../env.js";

/**
 * The staff console's Relying Party identity.
 *
 * The console's production home is `staff.pulsepay.com.ng`. WebAuthn binds a credential to an exact
 * RP ID + origin, so these must name the host the console is served from — a mismatch makes the
 * second factor fail with an opaque browser error. Env-overridable if the console ever moves.
 */
export const STAFF_RP_ID =
  process.env.STAFF_WEBAUTHN_RP_ID || (isProduction ? "staff.pulsepay.com.ng" : "localhost");
export const STAFF_RP_NAME = "PulsePay Staff";
export const STAFF_ORIGIN =
  process.env.STAFF_WEBAUTHN_ORIGIN ||
  (isProduction ? "https://staff.pulsepay.com.ng" : "http://localhost:5173");

export const STAFF_CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type StaffChallengePurpose = "register" | "authenticate";

export interface StaffCredentialRecord {
  id: number;
  staffAccountId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  deviceLabel: string | null;
  createdAt: Date | string | null;
  lastUsedAt: Date | string | null;
}

export interface StaffWebauthnStore {
  listCredentials(staffAccountId: string): Promise<StaffCredentialRecord[]>;
  findCredential(staffAccountId: string, credentialId: string): Promise<StaffCredentialRecord | null>;
  insertCredential(input: {
    staffAccountId: string;
    credentialId: string;
    publicKey: string;
    counter: number;
    deviceLabel: string | null;
    createdAt: Date;
  }): Promise<number>;
  touchCredential(id: number, counter: number, now: Date): Promise<void>;
  revokeCredential(staffAccountId: string, id: number, now: Date): Promise<boolean>;
  saveChallenge(input: {
    staffAccountId: string;
    purpose: StaffChallengePurpose;
    challenge: string;
    expiresAt: Date;
  }): Promise<void>;
  takeChallenge(staffAccountId: string, purpose: StaffChallengePurpose, now: Date): Promise<string | null>;
}

/**
 * Which second factor this staff member must use.
 *
 * Identical rule to `adminSecondFactorPolicy`: a passkey holder is passkey-only; no passkey with
 * enforcement on must enrol first (never a silent OTP fallback, which would make the setting
 * decorative); otherwise OTP.
 */
export function staffSecondFactorPolicy(input: {
  hasPasskey: boolean;
  enforcementOn: boolean;
}): "passkey" | "otp" | "enrolment_required" {
  if (input.hasPasskey) return "passkey";
  if (input.enforcementOn) return "enrolment_required";
  return "otp";
}

export function sanitiseDeviceLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
  return cleaned.length > 0 ? cleaned : null;
}

export interface StaffWebauthnDeps {
  store: StaffWebauthnStore;
  now?(): Date;
}

export type StaffRegistrationResult =
  | { ok: true; credentialId: string; deviceLabel: string | null }
  | { ok: false; reason: "no_challenge" | "verification_failed" | "already_registered" };

export type StaffAuthenticationResult =
  | { ok: true; credentialId: string; deviceLabel: string | null }
  | {
      ok: false;
      reason:
        | "no_challenge"
        | "no_credentials"
        | "unknown_credential"
        | "verification_failed"
        | "counter_regressed";
    };

export function createStaffWebauthnService(deps: StaffWebauthnDeps) {
  const now = () => deps.now?.() ?? new Date();

  return {
    async listCredentials(staffAccountId: string) {
      const rows = await deps.store.listCredentials(staffAccountId);
      return rows.map((r) => ({
        id: r.id,
        deviceLabel: r.deviceLabel,
        createdAt: r.createdAt,
        lastUsedAt: r.lastUsedAt,
      }));
    },

    async hasPasskey(staffAccountId: string): Promise<boolean> {
      const rows = await deps.store.listCredentials(staffAccountId);
      return rows.length > 0;
    },

    async beginRegistration(
      staffAccountId: string,
      staffEmail: string,
    ): Promise<PublicKeyCredentialCreationOptionsJSON> {
      const existing = await deps.store.listCredentials(staffAccountId);
      const options = await generateRegistrationOptions({
        rpName: STAFF_RP_NAME,
        rpID: STAFF_RP_ID,
        userID: new TextEncoder().encode(staffAccountId),
        userName: staffEmail,
        attestationType: "none",
        excludeCredentials: existing.map((c) => ({ id: c.credentialId })),
        authenticatorSelection: {
          userVerification: "required",
          residentKey: "preferred",
        },
      });
      await deps.store.saveChallenge({
        staffAccountId,
        purpose: "register",
        challenge: options.challenge,
        expiresAt: new Date(now().getTime() + STAFF_CHALLENGE_TTL_MS),
      });
      return options;
    },

    async completeRegistration(
      staffAccountId: string,
      response: RegistrationResponseJSON,
      deviceLabel: unknown,
    ): Promise<StaffRegistrationResult> {
      const expectedChallenge = await deps.store.takeChallenge(staffAccountId, "register", now());
      if (!expectedChallenge) return { ok: false, reason: "no_challenge" };

      let verification: VerifiedRegistrationResponse;
      try {
        verification = await verifyRegistrationResponse({
          response,
          expectedChallenge,
          expectedOrigin: STAFF_ORIGIN,
          expectedRPID: STAFF_RP_ID,
          requireUserVerification: true,
        });
      } catch {
        return { ok: false, reason: "verification_failed" };
      }
      if (!verification.verified || !verification.registrationInfo?.credential) {
        return { ok: false, reason: "verification_failed" };
      }

      const { credential } = verification.registrationInfo;
      const clash = await deps.store.findCredential(staffAccountId, credential.id);
      if (clash) return { ok: false, reason: "already_registered" };

      const label = sanitiseDeviceLabel(deviceLabel);
      await deps.store.insertCredential({
        staffAccountId,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString("base64url"),
        counter: credential.counter,
        deviceLabel: label,
        createdAt: now(),
      });
      return { ok: true, credentialId: credential.id, deviceLabel: label };
    },

    async beginAuthentication(staffAccountId: string): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
      const credentials = await deps.store.listCredentials(staffAccountId);
      if (credentials.length === 0) return null;
      const options = await generateAuthenticationOptions({
        rpID: STAFF_RP_ID,
        userVerification: "required",
        allowCredentials: credentials.map((c) => ({ id: c.credentialId })),
      });
      await deps.store.saveChallenge({
        staffAccountId,
        purpose: "authenticate",
        challenge: options.challenge,
        expiresAt: new Date(now().getTime() + STAFF_CHALLENGE_TTL_MS),
      });
      return options;
    },

    async completeAuthentication(
      staffAccountId: string,
      response: AuthenticationResponseJSON,
    ): Promise<StaffAuthenticationResult> {
      const expectedChallenge = await deps.store.takeChallenge(staffAccountId, "authenticate", now());
      if (!expectedChallenge) return { ok: false, reason: "no_challenge" };

      const credentials = await deps.store.listCredentials(staffAccountId);
      if (credentials.length === 0) return { ok: false, reason: "no_credentials" };

      const match = credentials.find((c) => c.credentialId === response.id);
      if (!match) return { ok: false, reason: "unknown_credential" };

      let verification: VerifiedAuthenticationResponse;
      try {
        verification = await verifyAuthenticationResponse({
          response,
          expectedChallenge,
          expectedOrigin: STAFF_ORIGIN,
          expectedRPID: STAFF_RP_ID,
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

      const newCounter = verification.authenticationInfo.newCounter;
      if (match.counter > 0 && newCounter <= match.counter) {
        return { ok: false, reason: "counter_regressed" };
      }

      await deps.store.touchCredential(match.id, newCounter, now());
      return { ok: true, credentialId: match.credentialId, deviceLabel: match.deviceLabel };
    },

    async revokeCredential(staffAccountId: string, id: number): Promise<{ ok: boolean; remaining: number }> {
      const ok = await deps.store.revokeCredential(staffAccountId, id, now());
      const remaining = (await deps.store.listCredentials(staffAccountId)).length;
      return { ok, remaining };
    },
  };
}

export type StaffWebauthnService = ReturnType<typeof createStaffWebauthnService>;
