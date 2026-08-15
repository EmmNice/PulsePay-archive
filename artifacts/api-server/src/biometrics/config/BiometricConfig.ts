/**
 * Facial verification configuration, read from the environment on every access.
 *
 * Getters rather than captured constants, matching ai/config/AIConfig and
 * payment/config/PaymentConfig: tests change process.env between cases and a
 * module-load snapshot silently ignores them.
 */
import { testModeAllowed } from "../../env.js";
import type { FacialProviderName } from "../types/IFacialVerificationProvider.js";

/**
 * Minimum similarity treated as a match, for engines that return a real score.
 *
 * 0.80 is a deliberate choice about which error is worse. A false accept lets
 * someone else into an account after a lockout; a false reject sends the rightful
 * owner to support, who can verify them by other means. The second failure is
 * recoverable, so the threshold sits on the strict side, and a provider verdict of
 * "no match" overrides the score regardless.
 */
const DEFAULT_MATCH_THRESHOLD = 0.8;

/** Failed facial checks allowed before the check itself is blocked for a while. */
const DEFAULT_MAX_ATTEMPTS = 5;

/** How long the facial check stays blocked once the attempts are spent. */
const DEFAULT_BLOCK_MINUTES = 60;

/**
 * Largest selfie accepted, in bytes of decoded image.
 *
 * 9PSB's own ceiling is 5 MB. Ours is lower because a liveness selfie has no
 * business being large, and the body limit on this app is 12 MB — a 5 MB base64
 * payload is nearly 7 MB on the wire.
 */
const DEFAULT_MAX_IMAGE_BYTES = 3 * 1024 * 1024;

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function envNumber(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const biometricConfig = {
  /**
   * Which engine performs comparisons.
   *
   * Defaults to 9psb because that is the identity provider already holding the
   * customer's verified record. `mock` is refused in production by the factory —
   * see the note there.
   */
  get provider(): FacialProviderName {
    const configured = env("FACIAL_VERIFICATION_PROVIDER")?.toLowerCase();
    if (configured === "mock") return "mock";
    if (configured === "9psb" || configured === "psb") return "9psb";
    return "9psb";
  },

  get matchThreshold(): number {
    const value = envNumber("FACIAL_MATCH_THRESHOLD", DEFAULT_MATCH_THRESHOLD);
    // A threshold outside (0,1] would either accept everything or nothing. Refuse
    // the value rather than the check.
    if (value <= 0 || value > 1) return DEFAULT_MATCH_THRESHOLD;
    return value;
  },

  get maxAttempts(): number {
    return Math.max(1, Math.floor(envNumber("FACIAL_MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS)));
  },

  get blockDurationMs(): number {
    return Math.max(1, Math.floor(envNumber("FACIAL_BLOCK_MINUTES", DEFAULT_BLOCK_MINUTES))) * 60 * 1000;
  },

  get maxImageBytes(): number {
    return Math.max(1024, Math.floor(envNumber("FACIAL_MAX_IMAGE_BYTES", DEFAULT_MAX_IMAGE_BYTES)));
  },

  /**
   * Whether to keep the validated selfie as the customer's baseline.
   *
   * On by default: without a baseline, the only facial check available is one that
   * costs an identity-authority lookup every time. Deployments that would rather
   * not hold face images can turn it off and fall back to Method 2 permanently.
   */
  get storeBaseline(): boolean {
    return env("FACIAL_STORE_BASELINE")?.toLowerCase() !== "false";
  },

  /** Mock comparisons are only ever permitted outside production. */
  get mockAllowed(): boolean {
    return testModeAllowed;
  },
} as const;
