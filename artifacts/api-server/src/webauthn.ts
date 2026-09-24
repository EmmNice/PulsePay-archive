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

const RP_ID = process.env.WEBAUTHN_RP_ID || (isProduction ? "pulsepay.com.ng" : "localhost");
const RP_NAME = "PulsePay";
const ORIGIN =
  process.env.WEBAUTHN_ORIGIN || (isProduction ? "https://pulsepay.com.ng" : "http://localhost:5173");

export const WEBAUTHN_SCOPES = ["transfer", "card_fund", "card_withdraw", "card_create", "card_reveal", "card_terminate", "voucher_purchase", "voucher_reveal"] as const;
export type WebauthnScope = (typeof WEBAUTHN_SCOPES)[number];

export function isWebauthnScope(value: unknown): value is WebauthnScope {
  return typeof value === "string" && (WEBAUTHN_SCOPES as readonly string[]).includes(value);
}

export const WEBAUTHN_GRANT_TTL_MS = 90 * 1000;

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
      userVerification: "preferred",
      residentKey: "preferred",
    },
  });
}

export type RegistrationCompletion =
  | { ok: true; deviceLabel: string | null }
  | { ok: false; reason: "verification_failed" | "no_credential" };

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
  | { ok: false; reason: "not_enrolled" | "verification_failed" | "counter_regressed" };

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
