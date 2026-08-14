/**
 * Structured resolution outcomes.
 *
 * ## Why free text was not enough
 *
 * Closing a case previously required only a free-text `resolution`. That is enough
 * to tell one customer what happened and useless for everything else: you cannot
 * count how many disputes ended in a refund, cannot tell a provider fault from a
 * customer error, cannot spot that the same root cause produced forty cases this
 * month, and cannot answer a regulator asking how complaints were disposed of.
 *
 * The free text stays — it is what the customer reads. A code is recorded
 * alongside it so the same facts are also countable.
 *
 * ## Why `refundIssued` is a flag rather than an inferred thing
 *
 * "Was the customer refunded" must not be a matter of interpreting prose. It is
 * the single most consequential fact about a payment complaint, and it needs to be
 * queryable for reconciliation against the actual credits.
 */

export interface ResolutionOutcome {
  code: string;
  label: string;
  /** Does this outcome mean the customer got money back? */
  refundIssued: boolean;
  /** Was the complaint justified? Drives quality reporting, not customer comms. */
  upheld: boolean;
  description: string;
}

export const RESOLUTION_OUTCOMES: readonly ResolutionOutcome[] = [
  {
    code: "REFUNDED",
    label: "Refunded",
    refundIssued: true,
    upheld: true,
    description: "The customer was refunded in full.",
  },
  {
    code: "PARTIALLY_REFUNDED",
    label: "Partially refunded",
    refundIssued: true,
    upheld: true,
    description: "The customer was refunded part of the amount.",
  },
  {
    code: "TRANSACTION_COMPLETED",
    label: "Transaction completed",
    refundIssued: false,
    upheld: true,
    description: "The payment was delayed but has now completed successfully.",
  },
  {
    code: "PROVIDER_FAULT_RESOLVED",
    label: "Provider fault — resolved",
    refundIssued: false,
    upheld: true,
    description: "A partner bank or provider caused the issue and has corrected it.",
  },
  {
    code: "CHARGEBACK_RAISED",
    label: "Chargeback raised",
    refundIssued: false,
    upheld: true,
    description: "A card chargeback has been raised with the issuer; the outcome follows their timeline.",
  },
  {
    code: "FRAUD_CONFIRMED",
    label: "Fraud confirmed",
    refundIssued: false,
    upheld: true,
    description: "Unauthorised activity was confirmed and the account secured.",
  },
  {
    code: "NO_FAULT_FOUND",
    label: "No fault found",
    refundIssued: false,
    upheld: false,
    description: "The transaction was processed correctly and no error was found.",
  },
  {
    code: "CUSTOMER_ERROR",
    label: "Customer error",
    refundIssued: false,
    upheld: false,
    description: "The instruction was carried out as given; the details supplied were incorrect.",
  },
  {
    code: "INFORMATION_PROVIDED",
    label: "Information provided",
    refundIssued: false,
    upheld: false,
    description: "The customer asked a question and it was answered.",
  },
  {
    code: "DUPLICATE",
    label: "Duplicate case",
    refundIssued: false,
    upheld: false,
    description: "Already being handled under another case.",
  },
  {
    code: "WITHDRAWN",
    label: "Withdrawn by customer",
    refundIssued: false,
    upheld: false,
    description: "The customer confirmed the case no longer needs action.",
  },
  {
    code: "NO_RESPONSE",
    label: "Closed — no response",
    refundIssued: false,
    upheld: false,
    description: "We asked for information and did not receive it.",
  },
] as const;

const BY_CODE = new Map(RESOLUTION_OUTCOMES.map((o) => [o.code, o]));

export function findResolutionOutcome(code: unknown): ResolutionOutcome | null {
  return typeof code === "string" ? BY_CODE.get(code) ?? null : null;
}

export function isResolutionCode(code: unknown): boolean {
  return findResolutionOutcome(code) !== null;
}

export function listResolutionOutcomes(): readonly ResolutionOutcome[] {
  return RESOLUTION_OUTCOMES;
}

/** Outcomes that mean money went back to the customer. For reconciliation. */
export function refundingCodes(): string[] {
  return RESOLUTION_OUTCOMES.filter((o) => o.refundIssued).map((o) => o.code);
}
