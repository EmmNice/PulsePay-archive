/**
 * 9PSB facial verification.
 *
 * ## What 9PSB actually does, and what it does not
 *
 * WaaS exposes `POST /api/v1/identity/initiate` with `type: "FACIAL"` and a
 * base64 `image`. The provider compares that image against the face on the
 * identity record behind the supplied BVN or NIN and answers `SUCCESS` with
 * `validated: true`, or a failure.
 *
 * Two consequences shape this adapter, and neither may be papered over:
 *
 *   1. **There is no similarity score.** The response carries a boolean. So
 *      `confidence` here is DERIVED from the verdict (1.0 / 0.0) and every result
 *      is flagged `scoreIsDerived: true`. Presenting a derived 1.0 to a reviewer as
 *      a measured similarity would be inventing evidence.
 *
 *   2. **There is no 1:1 comparison endpoint.** 9PSB will compare a selfie to an
 *      identity record; it will not compare two images we supply. So
 *      `compareToBaseline` is unsupported, and `capabilities` says so — the service
 *      routes to `verifyAgainstIdentity` instead of silently degrading.
 *
 * The docs review (docs/9psb-waas-v3.1-review.md) lists facial verification as an
 * available-but-unused capability, and notes it removes the SMS dependency —
 * which matters here because TERMII_API_KEY is unset and phone OTP is skipped.
 */
import { identityInitiate, psbWaasEnabled } from "../../psb-waas.js";
import { scrubProviderMessage } from "../../providerDiag.js";
import {
  FacialVerificationError,
  type FacialComparisonRequest,
  type FacialComparisonResult,
  type FacialProviderCapabilities,
  type IFacialVerificationProvider,
} from "../types/IFacialVerificationProvider.js";

export class PsbFacialProvider implements IFacialVerificationProvider {
  readonly name = "9psb" as const;

  readonly capabilities: FacialProviderCapabilities = {
    // 9PSB compares a selfie against an identity record, not against an image we hold.
    compareToBaseline: false,
    verifyAgainstIdentity: true,
    returnsScore: false,
  };

  isConfigured(): boolean {
    return psbWaasEnabled;
  }

  async compareToBaseline(_request: FacialComparisonRequest): Promise<FacialComparisonResult> {
    throw new FacialVerificationError(
      "9PSB does not expose a one-to-one face comparison; route to identity verification instead",
      "UNSUPPORTED_METHOD",
    );
  }

  async verifyAgainstIdentity(request: FacialComparisonRequest): Promise<FacialComparisonResult> {
    if (!this.isConfigured()) {
      throw new FacialVerificationError("9PSB WaaS credentials are not configured", "NOT_CONFIGURED");
    }
    if (!request.identity) {
      throw new FacialVerificationError("An identity (BVN or NIN) is required for this check", "UNSUPPORTED_METHOD");
    }
    if (!request.liveImage) {
      throw new FacialVerificationError("A selfie is required for a facial check", "INVALID_IMAGE");
    }

    try {
      const result = await identityInitiate({
        transactionRef: request.reference,
        phoneNo: request.identity.phone,
        type: "FACIAL",
        ...(request.identity.type === "BVN"
          ? { bvn: request.identity.number }
          : { nin: request.identity.number }),
        image: request.liveImage,
      });

      /*
       * Only an explicit SUCCESS carrying `validated: true` is a match.
       *
       * PENDING on this endpoint means the provider fell back to dispatching an
       * OTP, which is not a facial verification and must never be read as one — a
       * PENDING treated as success would unlock an account on the strength of a
       * request rather than a result.
       */
      const validated = result.status === "SUCCESS" && result.identityData?.validated === true;

      if (validated) {
        return {
          matched: true,
          confidence: 1,
          scoreIsDerived: true,
          method: "IDENTITY_AUTHORITY",
          provider: this.name,
        };
      }

      return {
        matched: false,
        confidence: 0,
        scoreIsDerived: true,
        method: "IDENTITY_AUTHORITY",
        provider: this.name,
        failureReason:
          result.status === "PENDING"
            ? "The provider could not complete a facial check and offered an OTP instead"
            : scrubProviderMessage(result.message ?? "Face did not match the identity record"),
      };
    } catch (err: any) {
      if (err instanceof FacialVerificationError) throw err;
      /*
       * A provider outage is not a failed match. Raising rather than returning
       * `matched: false` keeps "we could not check" distinguishable from "this is
       * not you" — the caller must not spend one of the customer's attempts on our
       * upstream being down.
       */
      throw new FacialVerificationError(
        scrubProviderMessage(err?.message ?? "9PSB facial verification failed"),
        "PROVIDER_UNAVAILABLE",
        true,
      );
    }
  }
}
