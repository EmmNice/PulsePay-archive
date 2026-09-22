/**
 * Face ID / Touch ID / fingerprint in place of the TRANSACTION PIN — the device
 * side of `api-server/src/biometricPin.ts`.
 *
 * ## Why this is a separate module from lib/biometricLogin.ts
 *
 * That module signs a customer IN. This one authorises a PAYMENT. They look
 * similar — both release a device-bound token from the Keychain / Android
 * Keystore behind `requireAuthentication: true`, both rotate on every use — and
 * that similarity is exactly why they must not share a key, a storage slot, or a
 * code path. A bug that let the sign-in token satisfy this module would mean a
 * phone unlocked once in the morning could spend from the wallet all day.
 *
 * So: its own Keychain key (`TOKEN_KEY` below, distinct from
 * `pulsepay_biometric_token`), its own enrolment endpoint
 * (`/api/auth/biometric/pin/*`, distinct from `/api/auth/biometric/*`), and its
 * own two-step shape:
 *
 *   read token  →  OS demands Face ID / fingerprint  →  token released
 *               →  POST /api/auth/biometric/pin/authorize
 *               →  single-use 90-second grant  →  sent WITH the debit
 *
 * The grant, not the token, is what a fund/transfer/reveal/terminate call
 * actually carries — see `biometricPin.ts` on the server for why a long-lived
 * credential is deliberately never sent to a debit endpoint.
 *
 * ## The "is it worth trying" flag
 *
 * `checkTxnBiometricAvailability()` below answers whether the OS CAN show a
 * biometric prompt. It says nothing about whether THIS account has actually
 * turned the feature on, and checking that by reading the token would raise the
 * OS prompt just to decide whether to show a button — which is the unprompted-
 * dialog behaviour that trains people to dismiss dialogs.
 *
 * So enrolment also sets a plain, non-secret preference flag
 * (`PREFERENCE_KEYS` in secureStorage.ts) purely to answer "should the PIN
 * screen even offer this". The flag grants nothing on its own; reading the real
 * token is still gated by the OS.
 */
import { Platform } from "react-native";
import { checkBiometricAvailability } from "./appLock";
import { preferenceStore, PREFERENCE_KEYS } from "./secureStorage";
import { api, ApiError, getOrCreateDeviceId } from "./api";
import { isSessionLevelRejection } from "./replayPolicy";
import { biometricLabel as labelFor, type BiometricKind, type MobileOs } from "./biometricLoginDisplay";

/**
 * What a biometric approval may authorise. Mirrors `TXN_BIOMETRIC_SCOPES` in the
 * api-server's biometricPin.ts — kept as a literal union rather than imported,
 * since the mobile bundle does not (and must not) depend on server source.
 */
/*
 * Kept identical to `TXN_BIOMETRIC_SCOPES` in the server's `biometricPin.ts`, which
 * explains why `card_withdraw` is its own scope rather than part of `card_fund`: a grant
 * minted to put money ONTO a card must not authorise taking it off again.
 */
export type TxnBiometricScope =
  | "transfer"
  | "card_fund"
  | "card_withdraw"
  /*
   * Issuing a card. Separate from `card_fund` because funding moves the customer's own money
   * onto a card they hold, whereas this buys one and starts a recurring maintenance charge.
   */
  | "card_create"
  | "card_reveal"
  | "card_terminate"
  /*
   * Buying a gift card. A wallet debit that converts a balance into a bearer instrument, so it is
   * not `transfer`: authorising money to a friend is not authorising a voucher code.
   */
  | "voucher_purchase"
  /*
   * Showing a stored voucher code and PIN — the analogue of `card_reveal`, and separate from
   * `voucher_purchase` because the reveal usually happens long after the purchase. A grant minted
   * to buy must not still authorise a reveal weeks later.
   */
  | "voucher_reveal";

const TOKEN_KEY = "pulsepay_txn_biometric_token";
/** The non-secret "should we offer the button" flag — from the shared key registry. */
const ENROLLED_HINT_KEY = PREFERENCE_KEYS.txnBiometricEnrolled;

const isNative = Platform.OS !== "web";

async function secureStoreModule() {
  return import("expo-secure-store");
}

export type TxnBiometricAvailability =
  | { available: true; kind: BiometricKind }
  | { available: false; reason: "unsupported_platform" | "no_hardware" | "not_enrolled" | "error" };

/**
 * Can the OS show a biometric prompt at all? NEVER raises one — pure capability
 * query, safe to call on every render of a PIN screen to decide what to show.
 */
export async function checkTxnBiometricAvailability(): Promise<TxnBiometricAvailability> {
  if (!isNative) return { available: false, reason: "unsupported_platform" };
  const hardware = await checkBiometricAvailability();
  if (!hardware.available) return { available: false, reason: hardware.reason === "error" ? "error" : hardware.reason };
  return { available: true, kind: hardware.kind };
}

/**
 * Has THIS install turned on biometric payment approval? Reads a plain
 * preference flag, not the secret token — answering this must never itself
 * trigger the OS prompt.
 */
export async function isTxnBiometricEnrolledHere(): Promise<boolean> {
  try {
    return (await preferenceStore.get(ENROLLED_HINT_KEY)) === "true";
  } catch {
    return false;
  }
}

/** "Face ID" / "fingerprint" — the platform's own term. */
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
    // Cancelled, failed, or the keystore entry was invalidated because the
    // device's biometric enrolment changed. All fall back to the PIN identically.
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

/** Forget the credential entirely, locally and via the flag. Safe if never enrolled. */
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
      /** WRONG_PIN / ACCOUNT_LOCKED / PIN_SETUP_REQUIRED etc. — for the caller to route on. */
      code?: string;
      attemptsLeft?: number;
    };

/**
 * Turn biometric payment approval ON. Requires the CURRENT transaction PIN —
 * the server re-verifies it through the real PIN gate (lockout, attempt
 * counter included), because a shortcut to the PIN must be created by somebody
 * who knows the PIN.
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

/** Turn it off, locally and on the server. Deliberately takes no PIN — see security.tsx. */
export async function disableTxnBiometric(): Promise<void> {
  await clearTxnBiometric();
  await api.post("/api/auth/biometric/pin/revoke", {}).catch(() => {});
}

export type TxnBiometricAuthorizeResult =
  | { ok: true; nonce: string }
  /**
   * No usable credential (never enrolled, cancelled, failed, expired, or the
   * server refused for an account-standing reason). The caller's reaction is
   * always the same: show the PIN keypad. The distinction is kept only so a
   * cancellation is not logged or surfaced as though it were an error.
   */
  | { ok: false; reason: "unavailable" | "cancelled" | "refused" };

/**
 * Exchange the device-held token — released by the OS biometric — for a
 * single-use grant scoped to `scope`, and persist the rotated token.
 *
 * This is the ONLY function that raises the OS prompt for a payment. Call it
 * only when the customer is at a step that is actually about to spend, never
 * speculatively — an unprompted Face ID dialog on screen mount is exactly the
 * pattern that trains people to dismiss real ones.
 */
export async function attemptTxnBiometricAuthorization(
  scope: TxnBiometricScope,
  promptMessage = "Confirm with Face ID to continue",
  /**
   * The amount about to be spent, in naira.
   *
   * Sent so the server can bind the grant to it: a grant authorised for ₦100 then
   * only authorises a ₦100 debit, not any debit of that kind. Face ID proves the
   * customer is present; it does not prove they agreed to a figure they were never
   * shown, and without this the amount was the one thing the authorisation did not
   * cover. See `TxnBiometricGrantRecord.amount` in the api-server's biometricPin.ts.
   *
   * Omitted for `card_reveal` and `card_terminate`, which move no value. Pass the
   * SAME number the debit request will carry — a rounded or re-derived figure would
   * make the comparison fail on a payment that was perfectly legitimate.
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

    // Persist the ROTATED token or the next attempt has nothing to read.
    const stored = await storeToken(res.token);
    if (!stored) await clearTxnBiometric();

    return { ok: true, nonce: res.biometricAuthorization };
  } catch (err) {
    /*
     * A refusal of THIS CREDENTIAL — expired, device mismatch, account no longer in good
     * standing — means this copy is dead. Forgetting it rather than retrying with it is
     * what stops a customer being shown a Face ID button that authenticates them and then
     * fails on every subsequent tap.
     *
     * But a 401 about the SESSION is not a statement about this credential, and treating
     * it as one is destructive. When the access token has expired or the session has been
     * revoked, the server answers 401 with a `code` — `ACCESS_TOKEN_EXPIRED`,
     * `ACCESS_TOKEN_INVALID`, `SESSION_REVOKED` — and the biometric enrolment is
     * completely fine. Deleting it there un-enrols the device for a transient
     * authentication problem, and the customer has to go back into Settings and set Face
     * ID up again without ever being told why it switched itself off.
     *
     * That is the second half of the failure this fixes: the retry spent the token, the
     * refusal was read as "credential dead", and the enrolment was destroyed. One guard
     * stops the replay; this one stops the collateral damage if anything else ever
     * produces a session-level 401 here.
     */
    if (isSessionLevelRejection(err)) {
      return { ok: false, reason: "refused" };
    }
    await clearTxnBiometric();
    return { ok: false, reason: "refused" };
  }
}

