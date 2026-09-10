/**
 * App-lock policy for the mobile client.
 *
 * ## What was wrong before
 *
 * `AuthContext.biometricUnlock()` returned `true` — "unlocked" — in three
 * situations that are not a successful authentication:
 *
 *     if (Platform.OS === 'web') return true;          // running on web
 *     if (!hasHardware || !isEnrolled) return true;    // no biometric hardware
 *     } catch { return true; }                          // ANY thrown error
 *
 * The lock was therefore defeated by running on web, by a handset with nothing
 * enrolled, or by provoking any exception inside the biometric call. A prompt
 * that gates nothing is worse than no prompt, because it tells the customer they
 * are protected when they are not. The web app deleted an equivalent piece of
 * theatre for the same reason — a WebAuthn assertion with `allowCredentials: []`
 * whose result was never sent anywhere.
 *
 * ## The policy
 *
 * This is a privacy gate over an already-authenticated session, exactly as the
 * web app's `features/security/lockPolicy.ts` states of itself. It is NOT an
 * authorisation boundary: the session cookie stays valid while locked, and what
 * actually protects money is the server-side transaction-PIN gate. What this gate
 * does is stop whoever is holding an unlocked handset from reading balances and
 * transaction history.
 *
 * Three properties make it sound:
 *
 *   1. **Fails closed.** Only an affirmative success from the OS unlocks. Every
 *      other outcome — no hardware, nothing enrolled, cancelled, lockout, thrown
 *      error — leaves it locked and routes to the password fallback.
 *   2. **A real fallback always exists.** Biometrics are legitimately unavailable
 *      on plenty of devices, so the fallback is the account password verified by
 *      the SERVER (`POST /api/auth/verify-password`), never by the device. A
 *      customer must always have a route back in that does not depend on hardware.
 *   3. **Elapsed time comes from a persisted wall-clock timestamp**, not from an
 *      in-memory timer. A timer stops when the process is suspended, which is
 *      precisely what makes a timed lock defeatable by killing the app.
 */
import { PREFERENCE_KEYS, preferenceStore } from "./secureStorage";
import { DEFAULT_LOCK_MODE as DEFAULT_MODE, isLockMode as isValidMode, type LockMode as Mode } from "./lockPolicy";

/*
 * The pure policy lives in lockPolicy.ts, which imports nothing — this module
 * pulls in react-native and expo-local-authentication, and anything importing it
 * cannot be unit-tested outside a native runtime. Re-exported here so callers have
 * one import site.
 */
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

// ── Persistence ─────────────────────────────────────────────────────────────

export async function readLockMode(): Promise<Mode> {
  try {
    const stored = await preferenceStore.get(PREFERENCE_KEYS.lockMode);
    return isValidMode(stored) ? stored : DEFAULT_MODE;
  } catch {
    // An unreadable preference must not weaken the lock.
    return DEFAULT_MODE;
  }
}

/**
 * Subscribers to the lock mode, so a change in Settings takes effect immediately.
 *
 * ## The bug this fixes
 *
 * `AppLockGate` read the mode once, in an effect keyed on `[signedIn]`, and the idle
 * timer closed over that value. So choosing "After 1 minute" in Settings did nothing
 * until the app was next backgrounded or relaunched — and with the default
 * (`immediately`, which has no idle rule) the gate's copy of the mode meant the idle
 * timer bailed out entirely on its first line. The customer chose a timeout, watched
 * it not happen, and concluded the setting was fake. It was: the gate never saw it.
 *
 * A listener set rather than polling, because the write and the read are in the same
 * process and there is nothing to poll for.
 */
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
  // Announce after the write, so a listener that re-reads the store sees the value.
  lockModeListeners.forEach((fn) => {
    try {
      fn(mode);
    } catch {
      // A misbehaving listener must not make the setting fail to save.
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

// ── Biometric availability and the unlock attempt ────────────────────────────

export type BiometricAvailability =
  | { available: true; kind: "face" | "fingerprint" | "iris" | "unknown" }
  | { available: false; reason: "unsupported_platform" | "no_hardware" | "not_enrolled" | "error" };

/**
 * What the OS says about biometrics right now.
 *
 * Reported honestly so the UI can offer the password fallback as the primary
 * action instead of a biometric button that cannot work. Nothing here grants
 * access — that is `attemptBiometricUnlock`.
 */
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
  /** The OS affirmatively authenticated the person holding the device. */
  | { unlocked: true }
  /**
   * Everything else. `fallbackToPassword` tells the caller to route to the
   * server-verified password path rather than leaving the customer stuck.
   */
  | {
      unlocked: false;
      reason: "unavailable" | "cancelled" | "failed" | "lockout" | "error";
      fallbackToPassword: true;
    };

/**
 * Ask the OS to authenticate the holder of the device.
 *
 * Returns `unlocked: true` ONLY on an affirmative success. Every other path —
 * including any thrown error — returns locked with a password fallback. That is
 * the whole point of this rewrite: there is no branch here that unlocks without
 * the OS having said yes.
 */
export async function attemptBiometricUnlock(
  promptMessage = "Unlock PulsePay",
  /**
   * What the OS sheet's cancel button says, i.e. what the caller falls back TO.
   *
   * Defaults to the app-lock case, where cancelling routes to the password. The card privacy gate
   * falls back to the transaction PIN instead, and a sheet offering "Use password" there would name
   * a credential that screen never asks for. A parameter rather than a second copy of this
   * function: nothing about the authentication differs, only the label.
   */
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
      // No OS-level passcode fallback: the fallback must be OUR password check,
      // which the server verifies. A device passcode proves possession of the
      // handset, not knowledge of the PulsePay account credential.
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
    // The previous implementation returned `true` here. That single line was the
    // whole vulnerability.
    return { unlocked: false, reason: "error", fallbackToPassword: true };
  }
}
