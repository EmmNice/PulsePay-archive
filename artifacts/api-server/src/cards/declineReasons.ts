export const FAILURE_CATEGORIES = [
  "INSUFFICIENT_FUNDS",
  "INVALID_DETAILS",
  "EXPIRED_CARD",
  "UNSUPPORTED_MERCHANT",
  "TIMEOUT",
  "LIMIT_EXCEEDED",
  "FRAUD",
  "OTHER",
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export function isFailureCategory(value: unknown): value is FailureCategory {
  return typeof value === "string" && (FAILURE_CATEGORIES as readonly string[]).includes(value);
}

export type Billability = "BILLABLE" | "NOT_BILLABLE" | "UNKNOWN";

export const NEVER_BILLABLE: readonly FailureCategory[] = ["TIMEOUT", "FRAUD", "OTHER"];

export const DEFAULT_PROTECTION_CATEGORIES: readonly FailureCategory[] = ["INSUFFICIENT_FUNDS"];

export type FailureAction = "NONE" | "COUNT_TOWARDS_FREEZE" | "SECURITY_REVIEW";

const REASON_PATTERNS: ReadonlyArray<{ patterns: readonly string[]; category: FailureCategory }> = [
  {
    category: "LIMIT_EXCEEDED",
    patterns: [
      "limit exceeded",
      "exceeds limit",
      "exceeded limit",
      "over limit",
      "transaction limit",
      "daily limit",
      "usage limit",
      "velocity",
      "too many attempts",
    ],
  },
  {
    category: "FRAUD",
    patterns: [
      "fraud",
      "suspected",
      "suspicious",
      "blocked by issuer",
      "security",
      "risk",
      "stolen",
      "lost card",
      "pick up card",
      "restricted",
    ],
  },
  {
    category: "EXPIRED_CARD",
    patterns: ["expired", "expiry", "expiration"],
  },
  {
    category: "INVALID_DETAILS",
    patterns: [
      "invalid card",
      "wrong card",
      "incorrect card",
      "card details",
      "invalid cvv",
      "wrong cvv",
      "incorrect cvv",
      "cvv mismatch",
      "invalid pin",
      "wrong pin",
      "incorrect pin",
      "avs",
      "address mismatch",
      "invalid number",
      "invalid expiry",
      "do not honour",
      "do not honor",
    ],
  },
  {
    category: "UNSUPPORTED_MERCHANT",
    patterns: [
      "unsupported merchant",
      "merchant not supported",
      "merchant not allowed",
      "restricted merchant",
      "blocked merchant",
      "mcc",
      "category not supported",
      "not permitted for this merchant",
    ],
  },
  {
    category: "TIMEOUT",
    patterns: [
      "timeout",
      "timed out",
      "no response",
      "network error",
      "try again",
      "system error",
      "processing error",
      "issuer unavailable",
      "service unavailable",
      "temporarily unavailable",
      "system unavailable",
    ],
  },
  {
    category: "INSUFFICIENT_FUNDS",
    patterns: [
      "insufficient",
      "not enough",
      "no funds",
      "low balance",
      "nsf",
      "declined due to balance",
    ],
  },
];

export function classifyFailureReason(raw: unknown): FailureCategory {
  if (typeof raw !== "string") return "OTHER";
  const text = raw.trim().toLowerCase();
  if (!text) return "OTHER";

  for (const { patterns, category } of REASON_PATTERNS) {
    for (const pattern of patterns) {
      if (text.includes(pattern)) return category;
    }
  }
  return "OTHER";
}

export interface ChargeEvidence {
  providerCharges?: number | null;
  chargeType?: string | null;
}

export function determineBillability(
  category: FailureCategory,
  evidence: ChargeEvidence = {},
): Billability {
  if (NEVER_BILLABLE.includes(category)) return "NOT_BILLABLE";

  const chargeType = (evidence.chargeType ?? "").trim().toUpperCase();
  if (chargeType === "CARD_DECLINE_FEE") return "BILLABLE";

  const charges = evidence.providerCharges;
  if (typeof charges === "number" && Number.isFinite(charges) && charges > 0) {
    return "BILLABLE";
  }

  return "UNKNOWN";
}

export function countsTowardsProtection(
  category: FailureCategory,
  billability: Billability,
  eligibleCategories: readonly FailureCategory[] = DEFAULT_PROTECTION_CATEGORIES,
): boolean {
  if (billability === "NOT_BILLABLE") return false;
  return eligibleCategories.includes(category);
}

export function actionFor(
  category: FailureCategory,
  billability: Billability,
  eligibleCategories: readonly FailureCategory[] = DEFAULT_PROTECTION_CATEGORIES,
): FailureAction {
  if (category === "FRAUD") return "SECURITY_REVIEW";
  if (countsTowardsProtection(category, billability, eligibleCategories)) {
    return "COUNT_TOWARDS_FREEZE";
  }
  return "NONE";
}

export function customerMessageFor(category: FailureCategory): string {
  switch (category) {
    case "INSUFFICIENT_FUNDS":
      return "That payment was declined because your card balance was too low. Top up the card and try again.";
    case "INVALID_DETAILS":
      return "That payment was declined because the card details entered did not match. Please check the card number, expiry date and CVV, then try again.";
    case "EXPIRED_CARD":
      return "That payment was declined because this card has expired. You'll need a replacement card to keep using it.";
    case "UNSUPPORTED_MERCHANT":
      return "That payment was declined because this merchant isn't supported for your card. Nothing is wrong with your card or balance.";
    case "LIMIT_EXCEEDED":
      return "That payment was declined because it would exceed your card's spending limit. Try a smaller amount, or check your card limits.";
    case "FRAUD":
      return "We've paused activity on your card as a security precaution. Please contact support@pulsepay.com.ng so we can verify and restore it.";
    case "TIMEOUT":
      return "That payment didn't complete because the connection timed out. You haven't been charged. Please try again.";
    case "OTHER":
      return "That payment didn't complete. You haven't been charged a fee. Please try again, or contact support if it keeps happening.";
  }
}

export function describeFailure(
  category: FailureCategory,
  billability: Billability,
  action: FailureAction,
): string {
  return `${category}/${billability}/${action}`;
}

export const REPEATED_FAILURE_FREEZE_REASON = "REPEATED_FAILED_TRANSACTIONS";

export const FRAUD_FREEZE_REASON = "FRAUD_ENGINE";
