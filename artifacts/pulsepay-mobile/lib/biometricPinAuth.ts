/**
 * Biometric approval in place of the transaction PIN; the device side of `api-server/src/biometricPin.ts`.
 *
 * Kept apart from lib/biometricLogin.ts (own Keychain key, own `/api/auth/biometric/pin/*` endpoints)
 * so a sign-in token can never authorise a payment. The OS releases the stored token, the server
 * exchanges it for a single-use 90-second grant, and only the grant is sent with the debit.
 * A non-secret preference flag records enrolment so the PIN screen can offer the option without
 * raising the OS prompt; the flag grants nothing.
 */
import { Platform } from "react-native";
import { checkBiometricAvailability } from "./appLock";
import { preferenceStore, PREFERENCE_KEYS } from "./secureStorage";
import { api, ApiError, getOrCreateDeviceId } from "./api";
import { isSessionLevelRejection } from "./replayPolicy";
import { biometricLabel as labelFor, type BiometricKind, type MobileOs } from "./biometricLoginDisplay";

/**
 * What a biometric approval may authorise. Kept identical to `TXN_BIOMETRIC_SCOPES` in the server's
 * biometricPin.ts as a literal union, since the mobile bundle must not import server source.
 * `card_withdraw` is separate from `card_fund` so a grant to fund a card cannot withdraw from it.
 */
export type TxnBiometricScope =
  | "transfer"
  | "card_fund"
  | "card_withdraw"
  /*
   * Issuing a card starts a recurring maintenance charge, so it is separate from `card_fund`.
   */
  | "card_create"
  | "card_reveal"
  | "card_terminate"
  /*
   * Buying a gift card turns balance into a bearer instrument, so it is not `transfer`.
   */
  | "voucher_purchase"
  /*
   * Showing a stored voucher code and PIN. Separate from `voucher_purchase` because the reveal
   * usually happens much later.
   */
  | "voucher_reveal";

const TOKEN_KEY = "pulsepay_txn_biometric_token";
/** Non-secret flag: whether to offer biometric approval on this install. */
const ENROLLED_HINT_KEY = PREFERENCE_KEYS.txnBiometricEnrolled;

const isNative = Platform.OS !== "web";

async function secureStoreModule() {
  return import("expo-secure-store");
}

export type TxnBiometricAvailability =
  | { available: true; kind: BiometricKind }
  | { available: false; reason: "unsupported_platform" | "no_hardware" | "not_enrolled" | "error" };

/**
 * Whether the OS can show a biometric prompt. Never raises one, so it is safe to call on every render.
 */
export async function checkTxnBiometricAvailability(): Promise<TxnBiometricAvailability> {
  if (!isNative) return { available: false, reason: "unsupported_platform" };
  const hardware = await checkBiometricAvailability();
  if (!hardware.available) return { available: false, reason: hardware.reason === "error" ? "error" : hardware.reason };
  return { available: true, kind: hardware.kind };
}

/**
 * Whether this install has enabled biometric payment approval. Reads the preference flag, not the
 * token, so it never triggers the OS prompt.
 */
export async function isTxnBiometricEnrolledHere(): Promise<boolean> {
  try {
    return (await preferenceStore.get(ENROLLED_HINT_KEY)) === "true";
  } catch {
    return false;
  }
}

/** The platform's own term, such as "Face ID" or "fingerprint". */
export function txnBiometricLabel(kind: BiometricKind): string {
  return labelFor(kind, Platform.OS as MobileOs);
}

async function storeToken(token: string): Promise<boolean> {
  if (!isNative) return false;
  try {
    const SecureStore = await secureStoreModule();
    await SecureStore.setItemAsync(TOKEN_KEY, token, {
      requireAuthentication: true,
      authenticationPrompt: "Confirm it's you to approve payments with Face ID",
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    return true;
  } catch {
    return false;
  }
}

async function readToken(promptMessage: string): Promise<string | null> {
  if (!isNative) return null;
  try {
    const SecureStore = await secureStoreModule();
    const token = await SecureStore.getItemAsync(TOKEN_KEY, {
      requireAuthentication: true,
      authenticationPrompt: promptMessage,
    });
    return token ?? null;
  } catch {
    // Cancelled, failed, or invalidated by a change to device biometric enrolment. All fall back to the PIN.
    return null;
  }
}

async function clearToken(): Promise<void> {
  if (!isNative) return;
  try {
    const SecureStore = await secureStoreModule();
    await SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => {});
  } catch {
    /* nothing to delete */
  }
}

/** Remove the local token and the enrolment flag. Safe if never enrolled. */
export async function clearTxnBiometric(): Promise<void> {
  await clearToken();
  await preferenceStore.set(ENROLLED_HINT_KEY, "false").catch(() => {});
}

export type TxnBiometricEnrolResult =
  | { enrolled: true }
  | {
      enrolled: false;
      reason:
        | "unsupported_platform"
        | "no_hardware"
        | "not_enrolled"
        | "error"
        /** The Keychain/Keystore refused `requireAuthentication`. */
        | "keystore_refused"
        /** The server refused: wrong PIN, no PIN configured, locked, or account not in good standing. */
        | "refused";
      message?: string;
      /** Server error code such as WRONG_PIN, ACCOUNT_LOCKED or PIN_SETUP_REQUIRED. */
      code?: string;
      attemptsLeft?: number;
    };

/**
 * Enable biometric payment approval. The server re-verifies the current transaction PIN through the
 * normal PIN gate, including lockout and the attempt counter.
 */
export async function enrollTxnBiometric(pin: string): Promise<TxnBiometricEnrolResult> {
  const availability = await checkTxnBiometricAvailability();
  if (!availability.available) return { enrolled: false, reason: availability.reason };

  const deviceId = await getOrCreateDeviceId();
  try {
    const issued = await api.post<{ token: string; expiresAt: string }>(
      "/api/auth/biometric/pin/enroll",
      { deviceId, pin },
    );
    const stored = await storeToken(issued.token);
    if (!stored) {
      // Never leave a live server-side credential with no protected local copy.
      await api.post("/api/auth/biometric/pin/revoke", {}).catch(() => {});
      return { enrolled: false, reason: "keystore_refused" };
    }
    await preferenceStore.set(ENROLLED_HINT_KEY, "true").catch(() => {});
    return { enrolled: true };
  } catch (err: any) {
    const data = err instanceof ApiError ? (err.data ?? {}) : {};
    return {
      enrolled: false,
      reason: "refused",
      message: err?.message,
      code: typeof data.code === "string" ? data.code : undefined,
      attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : undefined,
    };
  }
}

/** Disable locally and on the server. Takes no PIN; see security.tsx. */
export async function disableTxnBiometric(): Promise<void> {
  await clearTxnBiometric();
  await api.post("/api/auth/biometric/pin/revoke", {}).catch(() => {});
}

export type TxnBiometricAuthorizeResult =
  | { ok: true; nonce: string }
  /**
   * No usable credential; the caller always falls back to the PIN keypad. The reasons only stop a
   * cancellation being logged as an error.
   */
  | { ok: false; reason: "unavailable" | "cancelled" | "refused" };

/**
 * Exchange the biometric-released token for a single-use grant for `scope`, and store the rotated token.
 *
 * This is the only function that raises the OS prompt for a payment. Call it only when the customer
 * is about to spend, never on screen mount.
 */
export async function attemptTxnBiometricAuthorization(
  scope: TxnBiometricScope,
  promptMessage = "Confirm with Face ID to continue",
  /**
   * The amount about to be spent, in naira. The server binds the grant to it (see
   * `TxnBiometricGrantRecord.amount` in biometricPin.ts). Omit for `card_reveal` and
   * `card_terminate`. Pass exactly the number the debit request will carry, or it will be refused.
   */
  amount?: number,
): Promise<TxnBiometricAuthorizeResult> {
  const enrolledHere = await isTxnBiometricEnrolledHere();
  if (!enrolledHere) return { ok: false, reason: "unavailable" };

  // Raises the OS prompt.
  const token = await readToken(promptMessage);
  if (!token) return { ok: false, reason: "cancelled" };

  const deviceId = await getOrCreateDeviceId();
  try {
    const res = await api.post<{
      biometricAuthorization: string;
      token: string;
      tokenExpiresAt: string;
    }>("/api/auth/biometric/pin/authorize", {
      token,
      deviceId,
      scope,
      ...(typeof amount === "number" && Number.isFinite(amount) && amount > 0
        ? { amount }
        : {}),
    });

    // The token rotates on every use, so store the new one.
    const stored = await storeToken(res.token);
    if (!stored) await clearTxnBiometric();

    return { ok: true, nonce: res.biometricAuthorization };
  } catch (err) {
    /*
     * A refusal of this credential (expired, device mismatch, account standing) means the local
     * copy is dead, so forget it. A session-level 401 (`ACCESS_TOKEN_EXPIRED`, `ACCESS_TOKEN_INVALID`,
     * `SESSION_REVOKED`) says nothing about the enrolment, so keep it.
     */
    if (isSessionLevelRejection(err)) {
      return { ok: false, reason: "refused" };
    }
    await clearTxnBiometric();
    return { ok: false, reason: "refused" };
  }
}

