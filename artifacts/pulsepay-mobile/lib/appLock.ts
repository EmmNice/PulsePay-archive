import { PREFERENCE_KEYS, preferenceStore } from "./secureStorage";
import { DEFAULT_LOCK_MODE as DEFAULT_MODE, isLockMode as isValidMode, type LockMode as Mode } from "./lockPolicy";

export {
  DEFAULT_LOCK_MODE,
  LOCK_MODES,
  LOCK_MODE_LABELS,
  TRANSIENT_INACTIVE_GRACE_MS,
  idleLockDelayFor,
  isLockMode,
  lockDelayFor,
  shouldLockAfterBackground,
  shouldLockAfterIdle,
  type LockMode,
} from "./lockPolicy";

export async function readLockMode(): Promise<Mode> {
  try {
    const stored = await preferenceStore.get(PREFERENCE_KEYS.lockMode);
    return isValidMode(stored) ? stored : DEFAULT_MODE;
  } catch {
    return DEFAULT_MODE;
  }
}

type LockModeListener = (mode: Mode) => void;
const lockModeListeners = new Set<LockModeListener>();

export function subscribeLockMode(listener: LockModeListener): () => void {
  lockModeListeners.add(listener);
  return () => {
    lockModeListeners.delete(listener);
  };
}

export async function writeLockMode(mode: Mode): Promise<void> {
  await preferenceStore.set(PREFERENCE_KEYS.lockMode, mode);
  lockModeListeners.forEach((fn) => {
    try {
      fn(mode);
    } catch {
    }
  });
}

export async function markBackgrounded(now: number = Date.now()): Promise<void> {
  await preferenceStore.set(PREFERENCE_KEYS.backgroundedAt, String(now));
}

export async function readBackgroundedAt(): Promise<number | null> {
  try {
    const raw = await preferenceStore.get(PREFERENCE_KEYS.backgroundedAt);
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function clearBackgroundedAt(): Promise<void> {
  await preferenceStore.remove(PREFERENCE_KEYS.backgroundedAt);
}

export type BiometricAvailability =
  | { available: true; kind: "face" | "fingerprint" | "iris" | "unknown" }
  | { available: false; reason: "unsupported_platform" | "no_hardware" | "not_enrolled" | "error" };

export async function checkBiometricAvailability(): Promise<BiometricAvailability> {
  const { Platform } = await import("react-native");
  if (Platform.OS === "web") return { available: false, reason: "unsupported_platform" };
  try {
    const LocalAuth = await import("expo-local-authentication");
    if (!(await LocalAuth.hasHardwareAsync())) return { available: false, reason: "no_hardware" };
    if (!(await LocalAuth.isEnrolledAsync())) return { available: false, reason: "not_enrolled" };

    const types = await LocalAuth.supportedAuthenticationTypesAsync();
    const kind = types.includes(LocalAuth.AuthenticationType.FACIAL_RECOGNITION)
      ? "face"
      : types.includes(LocalAuth.AuthenticationType.FINGERPRINT)
        ? "fingerprint"
        : types.includes(LocalAuth.AuthenticationType.IRIS)
          ? "iris"
          : "unknown";
    return { available: true, kind };
  } catch {
    return { available: false, reason: "error" };
  }
}

export type BiometricUnlockOutcome =
  | { unlocked: true }
  | {
      unlocked: false;
      reason: "unavailable" | "cancelled" | "failed" | "lockout" | "error";
      fallbackToPassword: true;
    };

export async function attemptBiometricUnlock(
  promptMessage = "Unlock PulsePay",
  cancelLabel = "Use password",
): Promise<BiometricUnlockOutcome> {
  const availability = await checkBiometricAvailability();
  if (!availability.available) {
    return { unlocked: false, reason: "unavailable", fallbackToPassword: true };
  }

  try {
    const LocalAuth = await import("expo-local-authentication");
    const result = await LocalAuth.authenticateAsync({
      promptMessage,
      disableDeviceFallback: true,
      cancelLabel,
    });

    if (result.success) return { unlocked: true };

    const error = "error" in result ? String(result.error) : "";
    if (error === "user_cancel" || error === "system_cancel" || error === "app_cancel") {
      return { unlocked: false, reason: "cancelled", fallbackToPassword: true };
    }
    if (error === "lockout" || error === "lockout_permanent") {
      return { unlocked: false, reason: "lockout", fallbackToPassword: true };
    }
    return { unlocked: false, reason: "failed", fallbackToPassword: true };
  } catch {
    return { unlocked: false, reason: "error", fallbackToPassword: true };
  }
}
