export type FacialVerificationMethod = "BASELINE_TEMPLATE" | "IDENTITY_AUTHORITY";

export type FacialVerificationPurpose =
  | "ACCOUNT_UNLOCK"
  | "PASSWORD_RESET"
  | "KYC_BASELINE_CAPTURE"
  | "STEP_UP"
  | "SECURITY_RECOVERY";

export type FacialProviderName = "9psb" | "mock";

export interface FacialComparisonRequest {
  liveImage: string;
  baseline?: string;
  identity?: {
    type: "BVN" | "NIN";
    number: string;
    phone: string;
  };
  reference: string;
}

export interface FacialComparisonResult {
  matched: boolean;
  confidence: number;
  scoreIsDerived: boolean;
  method: FacialVerificationMethod;
  provider: FacialProviderName;
  failureReason?: string;
}

export interface FacialProviderCapabilities {
  compareToBaseline: boolean;
  verifyAgainstIdentity: boolean;
  returnsScore: boolean;
}

export interface IFacialVerificationProvider {
  readonly name: FacialProviderName;
  readonly capabilities: FacialProviderCapabilities;

  isConfigured(): boolean;

  compareToBaseline(request: FacialComparisonRequest): Promise<FacialComparisonResult>;

  verifyAgainstIdentity(request: FacialComparisonRequest): Promise<FacialComparisonResult>;
}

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
