import { Platform } from "react-native";
import { checkBiometricAvailability } from "./appLock";
import {
  biometricHintIsForAnotherAccount,
  biometricLabel as labelFor,
  type BiometricKind,
  type MobileOs,
} from "./biometricLoginDisplay";

const TOKEN_KEY = "pulsepay_biometric_token";
const HINT_KEY = "pulsepay_biometric_hint";

const isNative = Platform.OS !== "web";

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

export async function storeBiometricToken(token: string, email: string): Promise<boolean> {
  if (!isNative) return false;
  const SecureStore = await secureStoreModule();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await SecureStore.setItemAsync(TOKEN_KEY, token, {
        requireAuthentication: true,
        authenticationPrompt: "Confirm it's you to enable quick sign-in",
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      await (await asyncStorage()).setItem(HINT_KEY, email);
      return true;
    } catch (err) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        continue;
      }
      await clearBiometricToken().catch(() => {});
      return false;
    }
  }
  return false;
}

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

export async function persistRotatedToken(token: string, email: string): Promise<void> {
  const stored = await storeBiometricToken(token, email);
  if (!stored) await clearBiometricToken().catch(() => {});
}

export async function clearBiometricToken(): Promise<void> {
  if (!isNative) return;
  try {
    const SecureStore = await secureStoreModule();
    await SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => {});
  } catch {
  }
  try {
    await (await asyncStorage()).removeItem(HINT_KEY);
  } catch {
  }
}

/**
 * Retire this handset's quick sign-in when it belongs to someone other than `email`.
 *
 * Local only. The server-side token belongs to the other account, and the revoke endpoint
 * acts on whoever is signed in now — calling it here would revoke the wrong account's
 * enrolment. The other account's token is simply forgotten on this device.
 */
export async function forgetBiometricLoginIfForAnotherAccount(
  email: string | null | undefined,
): Promise<boolean> {
  if (!isNative) return false;
  let hint: string | null = null;
  try {
    hint = await (await asyncStorage()).getItem(HINT_KEY);
  } catch {
    return false;
  }
  if (!biometricHintIsForAnotherAccount(hint, email)) return false;
  await clearBiometricToken().catch(() => {});
  return true;
}

export { maskEmailForDisplay, type BiometricKind } from "./biometricLoginDisplay";

export function biometricLabel(kind: BiometricKind): string {
  return labelFor(kind, Platform.OS as MobileOs);
}
