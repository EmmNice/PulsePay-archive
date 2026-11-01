import { isProduction } from "../env";

/**
 * Identity Vault and facial-enrollment configuration. Read on every call (not cached at import) so
 * tests and a redeploy with changed variables behave the same way.
 */

export const PRODUCT_SCOPE = "pulsepay" as const;

/** Bump when the biometric privacy notice text changes; a consent is tied to the version shown. */
export const BIOMETRIC_NOTICE_VERSION = "2026-10-biometric-v1";

export type FacialEnrollmentProviderName = "smile_id" | "mock";

export type IdentityEnvironment = "SANDBOX" | "LIVE" | "SIMULATED";

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

export function facialEnrollmentProviderName(): FacialEnrollmentProviderName | null {
  const raw = (process.env.FACIAL_ENROLLMENT_PROVIDER ?? "").trim().toLowerCase();
  if (raw === "smile_id" || raw === "smileid" || raw === "smile") return "smile_id";
  if (raw === "mock") return "mock";
  return null;
}

/**
 * The mock provider decides results locally and exists only for automated tests and local
 * development. It is refused in production and requires ALLOW_TEST_MODE elsewhere, the same rule
 * the existing biometrics mock follows.
 */
export function mockFacialProviderAllowed(): boolean {
  return !isProduction && process.env.ALLOW_TEST_MODE === "true";
}

export function identityLimits() {
  return {
    /** Capture sessions a customer may open per rolling 24 hours (enrollment + verification). */
    sessionsPerDay: int("FACIAL_SESSIONS_PER_DAY", 6, 1, 50),
    /** Consecutive failed decisions before facial features lock for `lockMinutes`. */
    maxConsecutiveFailures: int("FACIAL_MAX_CONSECUTIVE_FAILURES", 3, 1, 20),
    lockMinutes: int("FACIAL_LOCK_MINUTES", 60, 5, 7 * 24 * 60),
    /** How long a capture session stays usable. */
    sessionTtlMinutes: int("FACIAL_SESSION_TTL_MINUTES", 15, 5, 60),
    /** Provider status queries per session (poll ceiling, protects the provider quota). */
    maxStatusPollsPerSession: int("FACIAL_MAX_STATUS_POLLS", 60, 5, 500),
    /** Accept webhook timestamps up to this far from our clock. */
    webhookSkewSeconds: int("SMILE_ID_WEBHOOK_SKEW_SECONDS", 300, 30, 3600),
  };
}

export function identityRetention() {
  return {
    /** Capture-session rows (job refs, outcomes) are operational data; purged after this. */
    sessionDays: int("IDENTITY_SESSION_RETENTION_DAYS", 90, 7, 3650),
    /** Staff access log retention. Default 7 years, the CBN record-keeping horizon. */
    accessLogDays: int("IDENTITY_ACCESS_LOG_RETENTION_DAYS", 7 * 365, 365, 20 * 365),
  };
}
