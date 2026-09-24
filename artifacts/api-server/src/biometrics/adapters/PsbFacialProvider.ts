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
      throw new FacialVerificationError(
        scrubProviderMessage(err?.message ?? "9PSB facial verification failed"),
        "PROVIDER_UNAVAILABLE",
        true,
      );
    }
  }
}
