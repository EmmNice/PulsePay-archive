import {
  FacialVerificationError,
  type FacialComparisonRequest,
  type FacialComparisonResult,
  type FacialProviderCapabilities,
  type IFacialVerificationProvider,
} from "../types/IFacialVerificationProvider.js";

export const MOCK_FACE_MISMATCH_MARKER = "MOCK_FACE_NO_MATCH";

export const MOCK_FACE_OUTAGE_MARKER = "MOCK_FACE_OUTAGE";

export class MockFacialProvider implements IFacialVerificationProvider {
  readonly name = "mock" as const;

  readonly capabilities: FacialProviderCapabilities = {
    compareToBaseline: true,
    verifyAgainstIdentity: true,
    returnsScore: true,
  };

  isConfigured(): boolean {
    return true;
  }

  async compareToBaseline(request: FacialComparisonRequest): Promise<FacialComparisonResult> {
    if (!request.baseline) {
      throw new FacialVerificationError("No baseline face artifact is stored for this customer", "NO_BASELINE");
    }
    return this.decide(request, "BASELINE_TEMPLATE");
  }

  async verifyAgainstIdentity(request: FacialComparisonRequest): Promise<FacialComparisonResult> {
    if (!request.identity) {
      throw new FacialVerificationError("An identity (BVN or NIN) is required for this check", "UNSUPPORTED_METHOD");
    }
    return this.decide(request, "IDENTITY_AUTHORITY");
  }

  private decide(
    request: FacialComparisonRequest,
    method: FacialComparisonResult["method"],
  ): FacialComparisonResult {
    if (!request.liveImage) {
      throw new FacialVerificationError("A selfie is required for a facial check", "INVALID_IMAGE");
    }
    if (request.liveImage.includes(MOCK_FACE_OUTAGE_MARKER)) {
      throw new FacialVerificationError("Mock facial engine is unavailable", "PROVIDER_UNAVAILABLE", true);
    }

    const mismatch = request.liveImage.includes(MOCK_FACE_MISMATCH_MARKER);
    return {
      matched: !mismatch,
      confidence: mismatch ? 0.42 : 0.97,
      scoreIsDerived: false,
      method,
      provider: this.name,
      ...(mismatch ? { failureReason: "Face did not match" } : {}),
    };
  }
}
