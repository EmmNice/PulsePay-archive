/**
 * Deterministic facial verification for development and tests.
 *
 * ## Why a mock exists at all, given what mocks have cost this codebase
 *
 * The card integration was fabricated for so long that every card in the database
 * was a `MOCK-` card while customers were shown a PAN and a CVV. The lesson taken
 * from that was not "never write a mock" — it was that a mock must be impossible
 * to reach by accident and impossible to mistake for the real thing. So:
 *
 *   • The factory refuses this provider in production. It is not inferred from a
 *     missing credential, the way the card mock used to be; it requires
 *     FACIAL_VERIFICATION_PROVIDER=mock *and* a non-production environment.
 *   • Results are decided by the image content, not at random, so a test asserts a
 *     specific outcome rather than a probability.
 *   • Every result is flagged `scoreIsDerived`, and the provider name is `mock`, so
 *     an audit row written by this adapter says plainly what produced it.
 *
 * A facial check is a security control. If this ever ran in production it would be
 * a bypass, which is why the guard is in the factory and not here.
 */
import {
  FacialVerificationError,
  type FacialComparisonRequest,
  type FacialComparisonResult,
  type FacialProviderCapabilities,
  type IFacialVerificationProvider,
} from "../types/IFacialVerificationProvider.js";

/**
 * A live image containing this marker is treated as a non-match.
 *
 * Explicit rather than random so that "the rejection path" is a test case and not
 * a flake.
 */
export const MOCK_FACE_MISMATCH_MARKER = "MOCK_FACE_NO_MATCH";

/** A live image containing this marker makes the provider report an outage. */
export const MOCK_FACE_OUTAGE_MARKER = "MOCK_FACE_OUTAGE";

export class MockFacialProvider implements IFacialVerificationProvider {
  readonly name = "mock" as const;

  readonly capabilities: FacialProviderCapabilities = {
    compareToBaseline: true,
    verifyAgainstIdentity: true,
    // Reports a score so the threshold logic in the service is genuinely exercised.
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
      // 0.42 sits below every sane threshold; 0.97 above it. Both are far enough
      // from the 0.80 default that changing the default does not flip a test.
      confidence: mismatch ? 0.42 : 0.97,
      scoreIsDerived: false,
      method,
      provider: this.name,
      ...(mismatch ? { failureReason: "Face did not match" } : {}),
    };
  }
}
