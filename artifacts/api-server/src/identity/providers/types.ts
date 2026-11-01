import type { IdentityEnvironment } from "../identityConfig";

/**
 * A biometric provider that enrolls a face and later authenticates against the enrolled reference.
 *
 * The contract is shaped by one rule: PulsePay never decides a liveness or match result from
 * anything a client sent. Capture happens in the provider's own SDK, the job is submitted by that
 * SDK directly to the provider, and the only input to a decision is `getJobStatus`, a
 * server-to-server query authenticated with PulsePay's own credentials.
 */

export type FacialJobProduct = "ENROLLMENT" | "AUTHENTICATION";

export type ProviderJobState =
  | "PROCESSING"
  /** Live person, and for authentication, matches the enrolled reference. */
  | "CLEAR"
  /** Spoof, replay, not live, or no match. */
  | "BLOCK"
  /** Provider wants a human review. Never treated as a pass. */
  | "ATTENTION"
  | "ERROR"
  | "NOT_FOUND";

export interface ProviderJobStatus {
  state: ProviderJobState;
  jobRef: string;
  /** Subject the provider says the job belongs to. Compared against ours before use. */
  subjectId: string | null;
  createdAt: Date | null;
}

export interface WebhookVerification {
  ok: boolean;
  reason?: string;
  jobRef?: string;
  subjectId?: string;
}

export interface CaptureClientConfig {
  provider: string;
  environment: "sandbox" | "production";
  partnerId: string;
  scriptUrl: string;
  product: "smartselfie" | "authentication";
  callbackUrl: string;
  partnerName: string;
  logoUrl: string;
  policyUrl: string;
  themeColor: string;
  /** Enhanced SmartSelfie: active liveness (head movements) on top of passive anti-spoofing. */
  strictMode: boolean;
}

export class FacialProviderUnavailableError extends Error {
  readonly code = "FACIAL_PROVIDER_UNAVAILABLE";
  constructor(message: string, readonly httpStatus?: number) {
    super(message);
  }
}

export interface FaceEnrollmentProvider {
  readonly name: string;
  environment(): IdentityEnvironment;
  isConfigured(): boolean;
  /** Short-lived token the capture SDK uses. Bound to `subjectId` and `product` by the provider. */
  createCaptureToken(input: { subjectId: string; product: FacialJobProduct }): Promise<string>;
  /** Server-side source of truth for a job's result. */
  getJobStatus(input: { subjectId: string; jobRef: string }): Promise<ProviderJobStatus>;
  /** Authenticates an inbound callback. A valid callback is a HINT to re-query, never a result. */
  verifyWebhook(headers: Record<string, string | string[] | undefined>, now?: Date): WebhookVerification;
  clientConfig(product: FacialJobProduct): CaptureClientConfig;
  isValidJobRef(jobRef: string): boolean;
}
