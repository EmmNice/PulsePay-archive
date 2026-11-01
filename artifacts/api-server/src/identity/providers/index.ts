import { isProduction } from "../../env";
import { facialEnrollmentProviderName } from "../identityConfig";
import { MockFaceProvider } from "./mockFaceProvider";
import { SmileIdProvider } from "./smileIdProvider";
import type { FaceEnrollmentProvider } from "./types";

let override: FaceEnrollmentProvider | null = null;
let warnedUnapproved = false;

/** Test seam. */
export function setFaceProviderForTests(provider: FaceEnrollmentProvider | null): void {
  override = provider;
}

/**
 * The configured facial-enrollment provider, or null when the feature is off.
 *
 * Off is the default: until FACIAL_ENROLLMENT_PROVIDER is set (and the provider's credentials are
 * present) every facial endpoint answers 503 FACIAL_ENROLLMENT_UNAVAILABLE and nothing is sent
 * anywhere. Turning it on is an explicit operator decision, and no paid service is used by default.
 */
export function getFaceProvider(): FaceEnrollmentProvider | null {
  if (override) return override;
  const name = facialEnrollmentProviderName();
  if (name === "smile_id") {
    // Production needs an explicit sign-off flag on top of credentials: real-device sandbox
    // testing, the DPIA and the Smile ID agreement are prerequisites no code can check.
    if (isProduction && process.env.FACIAL_ENROLLMENT_APPROVED !== "true") {
      if (!warnedUnapproved) {
        console.warn("[IdentityVault] Smile ID configured but FACIAL_ENROLLMENT_APPROVED is not true — facial enrollment stays OFF in production.");
        warnedUnapproved = true;
      }
      return null;
    }
    return new SmileIdProvider();
  }
  if (name === "mock") {
    if (isProduction) {
      console.error("[IdentityVault] FACIAL_ENROLLMENT_PROVIDER=mock refused in production");
      return null;
    }
    return new MockFaceProvider();
  }
  return null;
}

export * from "./types";
