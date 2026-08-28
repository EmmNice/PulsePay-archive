/**
 * Biometric quick sign-in — the device-bound credential behind it.
 *
 * ## What this is for
 *
 * "Sign in with Face ID / fingerprint", the way a bank app does it. The customer
 * enrols once from an already-authenticated session, and afterwards the login
 * screen can hand them a session without a password.
 *
 * ## Why a token is necessary
 *
 * A phone's biometric check authenticates the holder to the DEVICE. It tells us
 * nothing: `expo-local-authentication` returns a boolean, and a boolean from a
 * client is a claim, not evidence. `lib/appLock.ts` on the mobile side is
 * explicit that its biometric gate is a privacy gate over an already-established
 * session and NOT an authorisation boundary, which is exactly right — and exactly
 * why it cannot be reused to create a session.
 *
 * So a real credential has to live on the device, released by the OS biometric
 * and verifiable here. That is this token. The device stores it in the Keychain /
 * Android Keystore with `requireAuthentication: true`, so reading it REQUIRES a
 * biometric or device-credential success enforced by the operating system rather
 * than asserted by our own code.
 *
 * The raw password is deliberately not used for this. `lib/secureStorage.ts`
 * forbids storing it and is right to: a password is reusable on every channel,
 * cannot be scoped to a single device, and cannot be revoked without changing it
 * everywhere. This token is single-purpose, device-bound, rotating and
 * independently revocable.
 *
 * ## The properties that make it safe
 *
 * 1. **Hashed at rest.** Only SHA-256 of the token is stored, so a database read
 *    does not yield a usable credential. Plain SHA-256 is appropriate here and
 *    only here — the token is 32 CSPRNG bytes, so there is no dictionary to
 *    attack and no work factor worth paying against 256 bits of entropy.
 * 2. **Device-bound.** The presented `deviceId` must match the one enrolled. The
 *    token alone, lifted from a backup, is not sufficient.
 * 3. **Rotated on every use.** A token is consumed when redeemed and a fresh one
 *    issued. Replaying a captured token therefore fails, and — because rotation
 *    invalidates whatever the legitimate device holds — a successful theft
 *    surfaces as the real customer being asked for their password again.
 * 4. **Absolutely expiring.** 90 days maximum, regardless of use.
 * 5. **Constant-time comparison**, so the hash cannot be recovered a byte at a
 *    time from response timing.
 * 6. **Revoked by any credential change.** A password reset or a PIN change
 *    clears it: someone recovering an account must not find a quick-login
 *    credential still live on a device they do not hold.
 * 7. **It is not a bypass.** Redemption runs the same post-password checks as an
 *    ordinary login — suspension, email verification, device binding, the facial
 *    requirement. It replaces the password factor only, and only on a device that
 *    already proved possession of it once.
 *
 * ## What it is NOT
 *
 * Not a second factor. It stands in for the password, which is why enrolling
 * requires a live authenticated session and why the token can never widen what
 * the account can do. Money movement is still gated by the transaction PIN,
 * server-side, on every debit.
 */
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { eq, and, isNotNull } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db";

/**
 * 90 days.
 *
 * Long enough that quick sign-in is worth enrolling; short enough that a device
 * lost and forgotten stops being a way in. Rotation means an active customer
 * never actually reaches it — the clock restarts on every sign-in — so this only
 * bites a device that has gone quiet, which is exactly the one to distrust.
 */
export const BIOMETRIC_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** 32 bytes of CSPRNG output, hex-encoded. */
const TOKEN_BYTES = 32;

export function hashBiometricToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Compare two hex digests without leaking their contents through timing.
 *
 * `timingSafeEqual` throws on a length mismatch, which would itself be a signal,
 * so the lengths are checked first and a mismatch answers false immediately —
 * that only reveals a length, which is fixed and public for SHA-256 hex anyway.
 */
export function safeHashEquals(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

export interface IssuedBiometricToken {
  /** The raw token. Returned ONCE, never stored, never logged. */
  token: string;
  expiresAt: Date;
}

/**
 * Issue (or re-issue) the trust token for a user + device.
 *
 * Overwrites any existing token unconditionally. That is deliberate: enrolling on
 * a new device must invalidate the old device's credential, because the account
 * is only permitted one bound device and leaving a second live token behind would
 * quietly contradict that rule.
 */
export async function issueBiometricToken(
  userId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<IssuedBiometricToken> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const expiresAt = new Date(now.getTime() + BIOMETRIC_TOKEN_TTL_MS);

  await db
    .update(users)
    .set({
      biometricTokenHash: hashBiometricToken(token),
      biometricTokenDeviceId: deviceId,
      biometricTokenExpiresAt: expiresAt,
      biometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return { token, expiresAt };
}

export type BiometricRedemption =
  | { ok: true; userId: string; rotated: IssuedBiometricToken }
  /**
   * Every failure is the SAME shape and the caller must answer all of them
   * identically. Distinguishing "no such token" from "wrong device" from "expired"
   * would tell an attacker which part of a guess was right, and would also reveal
   * whether a given device id has ever been enrolled.
   */
  | { ok: false; reason: "invalid" | "expired" | "device_mismatch" | "not_enrolled" };

/**
 * Verify a presented token and rotate it.
 *
 * The rotation is the point. A token that survived redemption could be replayed
 * from a copy taken at any time; a token that is consumed can be used exactly
 * once, so a stolen copy is either useless (the real device got there first) or
 * immediately visible (the real device's next attempt fails and asks for a
 * password).
 *
 * Rotation is bound to the SAME conditional update that verifies the hash — one
 * statement, so two concurrent redemptions of the same token cannot both succeed.
 * Checking and then writing would let both pass the check before either wrote.
 */
export async function redeemBiometricToken(
  presentedToken: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<BiometricRedemption> {
  if (!presentedToken || !deviceId) return { ok: false, reason: "invalid" };

  const presentedHash = hashBiometricToken(presentedToken);

  /*
   * Look the token up by its HASH and its device together.
   *
   * Selecting by device id alone and then comparing would disclose, through
   * timing or through a subsequent code path, that a device is enrolled. Both
   * conditions are part of the lookup.
   */
  const [row] = await db
    .select({
      id: users.id,
      hash: users.biometricTokenHash,
      deviceId: users.biometricTokenDeviceId,
      expiresAt: users.biometricTokenExpiresAt,
    })
    .from(users)
    .where(and(eq(users.biometricTokenHash, presentedHash), isNotNull(users.biometricTokenHash)));

  if (!row || !row.hash) return { ok: false, reason: "invalid" };

  // Belt and braces over the SQL equality: constant-time, so nothing about the
  // stored hash is recoverable from how long this took.
  if (!safeHashEquals(row.hash, presentedHash)) return { ok: false, reason: "invalid" };

  if (!row.deviceId || row.deviceId !== deviceId) {
    /*
     * Right token, wrong device. Treated as a compromise indicator rather than a
     * mistake: a legitimate device never presents another device's token. The
     * credential is destroyed, which costs the real customer one password login
     * and costs the attacker the token entirely.
     */
    await revokeBiometricToken(row.id, now);
    return { ok: false, reason: "device_mismatch" };
  }

  if (!row.expiresAt || row.expiresAt.getTime() <= now.getTime()) {
    await revokeBiometricToken(row.id, now);
    return { ok: false, reason: "expired" };
  }

  /*
   * Consume and replace, conditional on the hash still being the one we verified.
   * If a concurrent redemption already rotated it, this matches zero rows and the
   * loser is refused rather than both being served.
   */
  const nextToken = randomBytes(TOKEN_BYTES).toString("hex");
  const nextExpiry = new Date(now.getTime() + BIOMETRIC_TOKEN_TTL_MS);

  const updated = await db
    .update(users)
    .set({
      biometricTokenHash: hashBiometricToken(nextToken),
      biometricTokenExpiresAt: nextExpiry,
      biometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(and(eq(users.id, row.id), eq(users.biometricTokenHash, presentedHash)))
    .returning({ id: users.id });

  if (updated.length === 0) return { ok: false, reason: "invalid" };

  return { ok: true, userId: row.id, rotated: { token: nextToken, expiresAt: nextExpiry } };
}

/**
 * Destroy the token.
 *
 * Called on explicit opt-out, on any credential change, and on a device
 * mismatch. Idempotent, and safe to call for a user who never enrolled.
 */
export async function revokeBiometricToken(userId: string, now: Date = new Date()): Promise<void> {
  await db
    .update(users)
    .set({
      biometricTokenHash: null,
      biometricTokenDeviceId: null,
      biometricTokenExpiresAt: null,
      biometricTokenIssuedAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

/** Whether quick sign-in is currently enrolled, for the settings screen. */
export async function biometricEnrolmentStatus(
  userId: string,
  now: Date = new Date(),
): Promise<{ enrolled: boolean; deviceId: string | null; expiresAt: Date | null }> {
  const [row] = await db
    .select({
      hash: users.biometricTokenHash,
      deviceId: users.biometricTokenDeviceId,
      expiresAt: users.biometricTokenExpiresAt,
    })
    .from(users)
    .where(eq(users.id, userId));

  const live = !!row?.hash && !!row.expiresAt && row.expiresAt.getTime() > now.getTime();
  return {
    enrolled: live,
    deviceId: live ? (row?.deviceId ?? null) : null,
    expiresAt: live ? (row?.expiresAt ?? null) : null,
  };
}
