/**
 * Biometric quick sign-in on the device side.
 *
 * ## How this actually authenticates anybody
 *
 * It does not, on its own — and that distinction is the whole design. A biometric
 * check on a phone proves the holder to the DEVICE. `expo-local-authentication`
 * hands back a boolean, and a boolean produced on the client is a claim about what
 * happened, not evidence of it; `lib/appLock.ts` is explicit that its biometric
 * gate is a privacy gate over an already-authenticated session and NOT an
 * authorisation boundary. Nothing about that can be upgraded into a session.
 *
 * So there is a real credential: a device-bound token issued by the server (see
 * `api-server/src/biometricAuth.ts`) and held here in hardware-backed storage with
 * `requireAuthentication: true`. That flag is what makes the biometric meaningful.
 * The Keychain / Android Keystore refuses to release the value until the OS itself
 * has authenticated the user, so the biometric gate is enforced by the platform
 * below our code rather than asserted by a branch inside it. We cannot skip it,
 * and neither can anything that has compromised our JavaScript.
 *
 * The sequence is therefore:
 *
 *   read token  →  OS demands Face ID / fingerprint  →  token released
 *               →  POST /api/auth/biometric/login    →  session
 *
 * If the OS check fails, there is no token, and there is nothing to send.
 *
 * ## Why not just remember the password
 *
 * `lib/secureStorage.ts` forbids storing the raw password and is right to. A
 * password works on every channel, cannot be scoped to one device, and cannot be
 * withdrawn without changing it everywhere. This token is single-purpose,
 * device-bound, rotated on every use, and revocable on its own — and the server
 * revokes it automatically on any credential change.
 *
 * ## Rotation
 *
 * The server consumes the token on redemption and returns a replacement, so a
 * copy captured at any point cannot be replayed. The replacement MUST be stored
 * or quick sign-in works exactly once — and if storing it fails, the right
 * outcome is to forget the credential entirely and fall back to the password,
 * which is what `persistRotatedToken` does.
 */
import { Platform } from "react-native";
import { checkBiometricAvailability } from "./appLock";
import {
  biometricLabel as labelFor,
  type BiometricKind,
  type MobileOs,
} from "./biometricLoginDisplay";

/**
 * Keychain / Keystore key for the trust token.
 *
 * Deliberately NOT in `SECURE_KEYS` alongside the session cookie: everything
 * there is written through `secureStore`, which does not pass
 * `requireAuthentication`. This value must never be readable without an OS
 * authentication, so it is read and written only through this module.
 */
const TOKEN_KEY = "pulsepay_biometric_token";
/**
 * The email the token belongs to, in ORDINARY storage.
 *
 * The login screen shows "Sign in as a•••@b.com" before any biometric prompt, so
 * this has to be readable without one — reading the token to discover the address
 * would trigger a Face ID prompt the moment the screen mounted, which is exactly
 * the unprompted-dialog behaviour that teaches people to dismiss them.
 *
 * It is a display hint and nothing more. It grants no access: the token is the
 * credential, and it is behind the OS gate.
 */
const HINT_KEY = "pulsepay_biometric_hint";

const isNative = Platform.OS !== "web";

/** Dynamic import so the web bundle never pulls in a native module it cannot use. */
async function secureStoreModule() {
  return import("expo-secure-store");
}

async function asyncStorage() {
  const mod = await import("@react-native-async-storage/async-storage");
  return mod.default;
}

export type BiometricLoginAvailability =
  | { available: true; email: string | null; kind: "face" | "fingerprint" | "iris" | "unknown" }
  | { available: false; reason: "unsupported_platform" | "no_hardware" | "not_enrolled" | "not_enrolled_here" | "error" };

/**
 * Can this device offer quick sign-in right now?
 *
 * Checked WITHOUT touching the token, so calling this never raises a biometric
 * prompt. `not_enrolled_here` means the hardware is fine but this install has no
 * token — a customer who has not set it up, or who signed out and cleared it.
 */
export async function biometricLoginAvailability(): Promise<BiometricLoginAvailability> {
  if (!isNative) return { available: false, reason: "unsupported_platform" };

  const hardware = await checkBiometricAvailability();
  if (!hardware.available) return { available: false, reason: hardware.reason };

  try {
    const hint = await (await asyncStorage()).getItem(HINT_KEY);
    if (!hint) return { available: false, reason: "not_enrolled_here" };
    return { available: true, email: hint, kind: hardware.kind };
  } catch {
    return { available: false, reason: "error" };
  }
}

/**
 * Store a freshly-issued token behind the OS authentication gate.
 *
 * `requireAuthentication: true` is the security property of this whole feature.
 * If the platform refuses it — some Android devices with no secure lock screen
 * configured — the token is NOT written unprotected as a fallback. A token
 * readable without authentication is a password-equivalent sitting in storage,
 * which is worse than not offering the feature. The caller reports that quick
 * sign-in is unavailable and the customer keeps using their password.
 */
export async function storeBiometricToken(token: string, email: string): Promise<boolean> {
  if (!isNative) return false;
  const SecureStore = await secureStoreModule();

  /*
   * TWO ATTEMPTS, and the retry is the fix for "quick sign-in disappears after I use it".
   *
   * This key is written behind the OS authentication gate (`requireAuthentication`). On
   * Android the write is a keystore ENCRYPT that uses the same auth-gated key as the read,
   * and a write issued in the same tick as the read that just authenticated the user can
   * come back with a transient `KeyStoreException` ("keystore busy" / the auth window not
   * yet settled). That single spurious failure was landing in the catch below, calling
   * `clearBiometricToken()`, and un-enrolling quick sign-in on the very login that used it —
   * exactly the reported "I sign in with biometrics and then it's gone".
   *
   * A short pause and one retry clears the transient case without weakening anything: the
   * token is unchanged, still auth-gated, still device-bound. Only a genuine, repeated
   * failure now un-enrolls.
   */
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await SecureStore.setItemAsync(TOKEN_KEY, token, {
        requireAuthentication: true,
        authenticationPrompt: "Confirm it's you to enable quick sign-in",
        // Must not travel to another device in a backup: the token is bound to THIS
        // device's id and would be refused there anyway, but a credential should not
        // be leaving the handset at all.
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      await (await asyncStorage()).setItem(HINT_KEY, email);
      return true;
    } catch (err) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        continue;
      }
      // Both attempts failed — this is not transient. Never leave a half-enrolled
      // state: a hint with no token would offer a biometric button that cannot work.
      await clearBiometricToken().catch(() => {});
      return false;
    }
  }
  return false;
}

/**
 * Read the token, which REQUIRES an OS authentication.
 *
 * Returns null on every failure — cancelled, failed, no longer enrolled, keystore
 * invalidated. The caller's response to all of them is the same: ask for the
 * password. There is deliberately no distinction offered, because there is no
 * different action to take.
 *
 * Android invalidates keystore entries when the device's biometric enrolment
 * changes (a new fingerprint added, all of them removed). That surfaces here as a
 * throw, and it is the correct behaviour to honour rather than work around: the
 * biometrics that authorised the enrolment are no longer the biometrics on the
 * device.
 */
export async function readBiometricToken(): Promise<string | null> {
  if (!isNative) return null;
  try {
    const SecureStore = await secureStoreModule();
    const token = await SecureStore.getItemAsync(TOKEN_KEY, {
      requireAuthentication: true,
      authenticationPrompt: "Sign in to PulsePay",
    });
    return token ?? null;
  } catch {
    return null;
  }
}

/**
 * Replace the stored token with the rotated one the server just issued.
 *
 * On failure the credential is DISCARDED rather than left stale. A stale token
 * has already been consumed server-side, so keeping it would give the customer a
 * biometric button that authenticates them and then fails — worse than a button
 * that is simply absent.
 */
export async function persistRotatedToken(token: string, email: string): Promise<void> {
  const stored = await storeBiometricToken(token, email);
  if (!stored) await clearBiometricToken().catch(() => {});
}

/** Forget the credential locally. Safe to call when nothing is stored. */
export async function clearBiometricToken(): Promise<void> {
  if (!isNative) return;
  try {
    const SecureStore = await secureStoreModule();
    await SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => {});
  } catch {
    // Nothing to delete.
  }
  try {
    await (await asyncStorage()).removeItem(HINT_KEY);
  } catch {
    // Nothing to delete.
  }
}

/*
 * The display helpers live in `biometricLoginDisplay.ts`, which imports nothing.
 * This module pulls in react-native and expo-secure-store, and anything importing
 * it cannot be unit-tested outside a native runtime — the same split as
 * lockPolicy.ts / appLock.ts. Re-exported here so callers have one import site.
 */
export { maskEmailForDisplay, type BiometricKind } from "./biometricLoginDisplay";

/** "Face ID" / "fingerprint" — the platform's own term for what the OS will show. */
export function biometricLabel(kind: BiometricKind): string {
  return labelFor(kind, Platform.OS as MobileOs);
}
