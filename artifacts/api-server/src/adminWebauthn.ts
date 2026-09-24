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

export const ADMIN_RP_ID =
  process.env.ADMIN_WEBAUTHN_RP_ID || (isProduction ? "staff.pulsepay.com.ng" : "localhost");
export const ADMIN_RP_NAME = "PulsePay Admin";
export const ADMIN_ORIGIN =
  process.env.ADMIN_WEBAUTHN_ORIGIN ||
  (isProduction ? "https://staff.pulsepay.com.ng" : "http://localhost:5173");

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
  takeChallenge(userId: string, purpose: AdminChallengePurpose, now: Date): Promise<string | null>;
}

export function adminSecondFactorPolicy(input: {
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
        excludeCredentials: existing.map((c) => ({ id: c.credentialId })),
        authenticatorSelection: {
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

      const newCounter = verification.authenticationInfo.newCounter;
      if (match.counter > 0 && newCounter <= match.counter) {
        return { ok: false, reason: "counter_regressed" };
      }

      await deps.store.touchCredential(match.id, newCounter, now());
      return { ok: true, credentialId: match.credentialId, deviceLabel: match.deviceLabel };
    },

    async revokeCredential(userId: string, id: number): Promise<{ ok: boolean; remaining: number }> {
      const ok = await deps.store.revokeCredential(userId, id, now());
      const remaining = (await deps.store.listCredentials(userId)).length;
      return { ok, remaining };
    },
  };
}

export type AdminWebauthnService = ReturnType<typeof createAdminWebauthnService>;
