/**
 * The port every facial-verification engine implements.
 *
 * Deliberately shaped like `payment/types/IPaymentProvider` and
 * `ai/types/IAIProvider`: features name a capability, never a vendor. Nothing
 * outside `src/biometrics/` should import an adapter, know a provider's error
 * shape, or hold a model/threshold constant.
 *
 * ## Two methods, because there are two genuinely different questions
 *
 * `compareToBaseline` answers "is this the same face as the one we hold for this
 * customer" — a 1:1 comparison against an artifact we captured earlier.
 *
 * `verifyAgainstIdentity` answers "is this the face on the identity record behind
 * this BVN or NIN" — the comparison is performed by the identity authority, and
 * we never see their reference image. This is the stronger check and the only one
 * available for a customer we hold no baseline for.
 *
 * A provider may support one and not the other; `capabilities` says which.
 */

/** Which comparison was performed, for the audit row and the caller's logic. */
export type FacialVerificationMethod = "BASELINE_TEMPLATE" | "IDENTITY_AUTHORITY";

/** Why a facial check is being run. Recorded against every attempt. */
export type FacialVerificationPurpose =
  | "ACCOUNT_UNLOCK"
  | "PASSWORD_RESET"
  | "KYC_BASELINE_CAPTURE"
  | "STEP_UP";

export type FacialProviderName = "9psb" | "mock";

export interface FacialComparisonRequest {
  /** Base64 image supplied by the customer for this check. Never persisted by an adapter. */
  liveImage: string;
  /** Decrypted baseline artifact, for BASELINE_TEMPLATE comparisons. */
  baseline?: string;
  /** For IDENTITY_AUTHORITY comparisons. */
  identity?: {
    type: "BVN" | "NIN";
    number: string;
    /** The provider requires a phone number on the identity call. */
    phone: string;
  };
  /** Correlates the provider call with our audit row. */
  reference: string;
}

export interface FacialComparisonResult {
  /** The provider's verdict. Never inferred from `confidence` by the caller. */
  matched: boolean;
  /**
   * 0..1 similarity.
   *
   * IMPORTANT: not every engine returns a score. 9PSB returns a boolean
   * `validated`, so its adapter reports a confidence derived from that verdict and
   * sets `scoreIsDerived`. A caller must not present a derived score to a customer
   * or a reviewer as though it were measured.
   */
  confidence: number;
  scoreIsDerived: boolean;
  method: FacialVerificationMethod;
  provider: FacialProviderName;
  /** Provider-safe reason a check failed. Already scrubbed of PII. */
  failureReason?: string;
}

export interface FacialProviderCapabilities {
  compareToBaseline: boolean;
  verifyAgainstIdentity: boolean;
  /** True when the engine returns a real similarity score rather than a verdict. */
  returnsScore: boolean;
}

export interface IFacialVerificationProvider {
  readonly name: FacialProviderName;
  readonly capabilities: FacialProviderCapabilities;

  /** True when this provider has the credentials it needs to answer at all. */
  isConfigured(): boolean;

  compareToBaseline(request: FacialComparisonRequest): Promise<FacialComparisonResult>;

  verifyAgainstIdentity(request: FacialComparisonRequest): Promise<FacialComparisonResult>;
}

/**
 * Raised for a provider-side failure. Distinct from "the faces did not match",
 * which is an ordinary result — conflating the two would let an outage read as a
 * rejection, or a rejection read as an outage.
 */
export class FacialVerificationError extends Error {
  constructor(
    message: string,
    readonly code:
      | "NOT_CONFIGURED"
      | "UNSUPPORTED_METHOD"
      | "PROVIDER_UNAVAILABLE"
      | "INVALID_IMAGE"
      | "NO_BASELINE",
    readonly retryable = false,
  ) {
    super(message);
    this.name = "FacialVerificationError";
  }
}
