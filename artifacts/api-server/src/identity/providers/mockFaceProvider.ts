import { mockFacialProviderAllowed, type IdentityEnvironment } from "../identityConfig";
import {
  FacialProviderUnavailableError,
  type CaptureClientConfig,
  type FaceEnrollmentProvider,
  type FacialJobProduct,
  type ProviderJobStatus,
  type WebhookVerification,
} from "./types";

/**
 * Simulated provider for automated tests and local development.
 *
 * Every result it reports is one a test put there with `seedJob`. Nothing about it measures a face,
 * so any result recorded through it is labelled environment = SIMULATED and can never be mistaken
 * for a real biometric verification. Refused outright in production (see `mockFacialProviderAllowed`).
 */
interface SeededJob {
  subjectId: string;
  state: ProviderJobStatus["state"];
  /** null simulates a provider response without a creation time. */
  createdAt: Date | null;
}

const jobs = new Map<string, SeededJob>();
let unavailable = false;

export const mockFaceProviderControl = {
  seedJob(jobRef: string, job: SeededJob): void {
    jobs.set(jobRef, job);
  },
  setUnavailable(value: boolean): void {
    unavailable = value;
  },
  reset(): void {
    jobs.clear();
    unavailable = false;
  },
};

export class MockFaceProvider implements FaceEnrollmentProvider {
  readonly name = "mock";

  environment(): IdentityEnvironment {
    return "SIMULATED";
  }

  isConfigured(): boolean {
    return mockFacialProviderAllowed();
  }

  isValidJobRef(jobRef: string): boolean {
    return /^job_mock_[a-z0-9_]{1,64}$/.test(jobRef);
  }

  async createCaptureToken(input: { subjectId: string; product: FacialJobProduct }): Promise<string> {
    if (!this.isConfigured()) throw new FacialProviderUnavailableError("mock provider refused here");
    if (unavailable) throw new FacialProviderUnavailableError("mock provider unavailable");
    return `mock-token:${input.product}:${input.subjectId}`;
  }

  async getJobStatus(input: { subjectId: string; jobRef: string }): Promise<ProviderJobStatus> {
    if (!this.isConfigured()) throw new FacialProviderUnavailableError("mock provider refused here");
    if (unavailable) throw new FacialProviderUnavailableError("mock provider timed out");
    const job = jobs.get(input.jobRef);
    // Same rule as Smile ID: another subject's job is indistinguishable from a missing one.
    if (!job || job.subjectId !== input.subjectId) {
      return { state: "NOT_FOUND", jobRef: input.jobRef, subjectId: null, createdAt: null };
    }
    return { state: job.state, jobRef: input.jobRef, subjectId: job.subjectId, createdAt: job.createdAt };
  }

  verifyWebhook(headers: Record<string, string | string[] | undefined>): WebhookVerification {
    const secret = process.env.MOCK_FACE_WEBHOOK_SECRET ?? "";
    const presented = String(headers["x-mock-signature"] ?? "");
    if (!this.isConfigured() || !secret || presented !== secret) return { ok: false, reason: "SIGNATURE_MISMATCH" };
    return {
      ok: true,
      jobRef: String(headers["smileid-job-id"] ?? "") || undefined,
      subjectId: String(headers["user-id"] ?? "") || undefined,
    };
  }

  clientConfig(product: FacialJobProduct): CaptureClientConfig {
    return {
      provider: this.name,
      environment: "sandbox",
      partnerId: "0",
      scriptUrl: "",
      product: product === "ENROLLMENT" ? "smartselfie" : "authentication",
      callbackUrl: "",
      partnerName: "PulsePay (simulated)",
      logoUrl: "",
      policyUrl: "",
      themeColor: "#0F766E",
      strictMode: true,
    };
  }
}
