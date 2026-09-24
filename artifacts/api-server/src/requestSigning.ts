import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db.js";
import { encryptPii, decryptPii } from "./kyc.js";

const SECRET_BYTES = 32;

export const SIGNATURE_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

export interface IssuedSigningSecret {
  secret: string;
  issuedAt: Date;
}

export async function issueSigningSecret(
  userId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<IssuedSigningSecret> {
  const secret = randomBytes(SECRET_BYTES).toString("hex");

  await db
    .update(users)
    .set({
      reqSigningSecretEncrypted: encryptPii(secret),
      reqSigningSecretDeviceId: deviceId,
      reqSigningSecretIssuedAt: now,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return { secret, issuedAt: now };
}

export async function revokeSigningSecret(userId: string, now: Date = new Date()): Promise<void> {
  await db
    .update(users)
    .set({
      reqSigningSecretEncrypted: null,
      reqSigningSecretDeviceId: null,
      reqSigningSecretIssuedAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

export function hashRequestBody(rawBody: Buffer | string | undefined): string {
  const buf = rawBody === undefined ? Buffer.alloc(0) : Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  return createHash("sha256").update(buf).digest("hex");
}

export function canonicalSigningString(input: {
  method: string;
  path: string;
  timestamp: string;
  bodyHash: string;
}): string {
  return `${input.method.toUpperCase()}\n${input.path}\n${input.timestamp}\n${input.bodyHash}`;
}

export function signingKeyFromSecret(secret: string): Buffer | null {
  if (typeof secret !== "string" || !/^[0-9a-f]{64}$/i.test(secret)) return null;
  return Buffer.from(secret, "hex");
}

function computeSignature(secret: string, canonical: string): string | null {
  const key = signingKeyFromSecret(secret);
  if (!key) return null;
  return createHmac("sha256", key).update(canonical, "utf8").digest("hex");
}

function signaturesMatch(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

export type SignatureVerification =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "not_enrolled"
        | "device_mismatch"
        | "missing_device_id"
        | "stale_timestamp"
        | "invalid_signature"
        | "malformed_secret";
    };

export async function verifySignedRequest(input: {
  userId: string;
  deviceId: string | undefined;
  method: string;
  path: string;
  timestamp: string;
  bodyHash: string;
  signature: string;
  now?: Date;
}): Promise<SignatureVerification> {
  const now = input.now ?? new Date();

  const [row] = await db
    .select({
      secretEncrypted: users.reqSigningSecretEncrypted,
      deviceId: users.reqSigningSecretDeviceId,
    })
    .from(users)
    .where(eq(users.id, input.userId));

  if (!row?.secretEncrypted) return { ok: false, reason: "not_enrolled" };

  if (!input.deviceId) return { ok: false, reason: "missing_device_id" };
  if (row.deviceId !== input.deviceId) return { ok: false, reason: "device_mismatch" };

  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now.getTime() - ts) > SIGNATURE_TIMESTAMP_WINDOW_MS) {
    return { ok: false, reason: "stale_timestamp" };
  }

  let secret: string;
  try {
    secret = decryptPii(row.secretEncrypted);
  } catch (err: any) {
    console.error(
      `[RequestSigning] the stored signing secret for user ${input.userId} could not be ` +
        `decrypted (${err?.message ?? "unknown error"}). The account cannot sign requests until ` +
        `its next login re-issues one. If this is happening to more than one account, the PII ` +
        `encryption key has changed without these secrets being re-issued.`,
    );
    return { ok: false, reason: "malformed_secret" };
  }

  const canonical = canonicalSigningString({
    method: input.method,
    path: input.path,
    timestamp: input.timestamp,
    bodyHash: input.bodyHash,
  });
  const expected = computeSignature(secret, canonical);
  if (expected === null) {
    console.error(
      `[RequestSigning] the stored signing secret for user ${input.userId} is not 32 ` +
        `hex-encoded bytes, so no HMAC key can be derived from it. The account cannot ` +
        `sign requests until its next login re-issues one.`,
    );
    return { ok: false, reason: "malformed_secret" };
  }

  if (!signaturesMatch(expected, input.signature)) {
    return { ok: false, reason: "invalid_signature" };
  }

  return { ok: true };
}

export function requireSignedRequestIfEnrolled(getUserId: (req: any) => string | undefined) {
  return async (req: any, res: any, next: any): Promise<void> => {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }

    const signature = req.headers["x-signature"];
    const timestamp = req.headers["x-signature-timestamp"];
    const deviceId = req.headers["x-device-id"];

    if (typeof signature !== "string" || typeof timestamp !== "string") {
      const enrolled = await accountHasSigningSecret(userId);
      if (!enrolled) {
        next();
        return;
      }
      logRequestSigningFailure(req, userId, "invalid_signature");
      res.status(401).json({
        code: "SIGNATURE_REQUIRED",
        message: "This request could not be verified. Please try again.",
      });
      return;
    }

    const bodyHash = hashRequestBody(req.rawBody);
    const outcome = await verifySignedRequest({
      userId,
      deviceId: typeof deviceId === "string" ? deviceId : undefined,
      method: req.method,
      path: req.path,
      timestamp,
      bodyHash,
      signature,
    });

    if (outcome.ok) {
      next();
      return;
    }

    if (outcome.reason === "not_enrolled") {
      next();
      return;
    }

    logRequestSigningFailure(req, userId, outcome.reason);
    res.status(401).json({
      code: "SIGNATURE_INVALID",
      message: "This request could not be verified. Please try again.",
    });
  };
}

async function accountHasSigningSecret(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ secretEncrypted: users.reqSigningSecretEncrypted })
    .from(users)
    .where(eq(users.id, userId));
  return !!row?.secretEncrypted;
}

function logRequestSigningFailure(req: any, userId: string, reason: string): void {
  void import("./securityTelemetry.js").then(({ logSecurityEvent, getClientIp }) => {
    logSecurityEvent("request_signature_rejected", {
      userId,
      ipAddress: getClientIp(req),
      endpoint: req.path,
      severity:
        reason === "device_mismatch"
          ? "high"
          : reason === "malformed_secret" || reason === "missing_device_id"
            ? "medium"
            : "low",
      details: `Signed request rejected (${reason})`,
    }).catch(() => {});
  });
}
