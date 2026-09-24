import { mapSwervFundingStatus } from "../payment/adapters/swerv/status.js";

export type ProviderFundingVerdict =
  | "SUCCESS"
  | "FAILED"
  | "PROCESSING"
  | "NOT_FOUND"
  | "NETWORK_ERROR"
  | "UNKNOWN";

export type ReconcilerAction =
  | "SETTLE_SUCCESS"
  | "FLAG_FOR_REFUND"
  | "RETRY"
  | "ESCALATE";

export interface FundingDecision {
  action: ReconcilerAction;
  reason: string;
  financial: boolean;
  autoRefundable: boolean;
}

export interface FundingDecisionInput {
  verdict: ProviderFundingVerdict;
  ageMinutes: number;
  slaMinutes: number;
  notFoundGraceMinutes: number;
  matchedOnProviderIdentifier: boolean;
}

export function decideFundingAction(input: FundingDecisionInput): FundingDecision {
  const { verdict, ageMinutes, slaMinutes, notFoundGraceMinutes } = input;
  const pastSla = ageMinutes >= slaMinutes;

  switch (verdict) {
    case "SUCCESS": {
      if (!input.matchedOnProviderIdentifier) {
        return {
          action: pastSla ? "ESCALATE" : "RETRY",
          reason:
            "the issuer reports a matching funding, but it was matched on amount and time " +
            "rather than on its own identifier, which is not specific enough to settle a debit",
          financial: false,
          autoRefundable: false,
        };
      }
      return {
        action: "SETTLE_SUCCESS",
        reason: "the issuer confirms this funding COMPLETED, matched on its own identifier",
        financial: false,
        autoRefundable: false,
      };
    }

    case "FAILED": {
      if (!input.matchedOnProviderIdentifier) {
        return {
          action: pastSla ? "ESCALATE" : "RETRY",
          reason:
            "a failed funding was matched on amount and time rather than on its own " +
            "identifier — too weak to return money on",
          financial: false,
          autoRefundable: false,
        };
      }
      return {
        action: "FLAG_FOR_REFUND",
        reason: "the issuer states this funding FAILED, matched on its own identifier",
        financial: true,
        autoRefundable: true,
      };
    }

    case "NOT_FOUND": {
      if (ageMinutes < notFoundGraceMinutes) {
        return {
          action: "RETRY",
          reason:
            `the issuer has no record of this funding, but it is only ${Math.floor(ageMinutes)} ` +
            `minutes old — absence is not yet evidence`,
          financial: false,
          autoRefundable: false,
        };
      }
      return {
        action: "FLAG_FOR_REFUND",
        reason:
          `the issuer has no record of this funding after ${Math.floor(ageMinutes)} minutes, ` +
          `so it never reached them`,
        financial: true,
        autoRefundable: false,
      };
    }

    case "PROCESSING":
      return {
        action: pastSla ? "ESCALATE" : "RETRY",
        reason: pastSla
          ? `the issuer still reports PROCESSING after ${Math.floor(ageMinutes)} minutes — a human must decide`
          : "the issuer still reports PROCESSING; asking again",
        financial: false,
        autoRefundable: false,
      };

    case "NETWORK_ERROR":
      return {
        action: pastSla ? "ESCALATE" : "RETRY",
        reason: pastSla
          ? `the issuer could not be reached for ${Math.floor(ageMinutes)} minutes — a human must decide`
          : "the issuer could not be reached; asking again",
        financial: false,
        autoRefundable: false,
      };

    case "UNKNOWN":
    default:
      return {
        action: pastSla ? "ESCALATE" : "RETRY",
        reason: pastSla
          ? `the issuer's answer could not be classified after ${Math.floor(ageMinutes)} minutes — a human must decide`
          : "the issuer's answer could not be classified; asking again",
        financial: false,
        autoRefundable: false,
      };
  }
}

export function classifyProviderFundingRecord(
  record: { status?: string | null; category?: string | null } | null,
): ProviderFundingVerdict {
  if (!record) return "NOT_FOUND";
  switch (mapSwervFundingStatus(record.status)) {
    case "SUCCESS":
      return "SUCCESS";
    case "DECLINED":
    case "FAILED":
    case "REVERSED":
      return "FAILED";
    case "PENDING":
      return "PROCESSING";
    default:
      return "UNKNOWN";
  }
}
