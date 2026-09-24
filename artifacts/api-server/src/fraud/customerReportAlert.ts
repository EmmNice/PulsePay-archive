import { REVIEW_THRESHOLD } from "./thresholds.js";

export const CUSTOMER_REPORT_RULE = "CUSTOMER_REPORT";

export function isFraudReport(category: string, issueType: string): boolean {
  return category === "security" && (issueType === "fraud" || issueType === "unauthorised_transaction");
}

export interface CustomerReportAlertInput {
  userId: string;
  ticketReference: string;
  issueType: string;
  description?: string | null;
  transactionReference?: string | null;
  amount?: number | null;
}

const NOTE_MAX = 500;

export function buildCustomerReportAlert(input: CustomerReportAlertInput) {
  return {
    userId: input.userId,
    walletId: null as number | null,
    action: CUSTOMER_REPORT_RULE,
    amount: (input.amount != null && Number.isFinite(input.amount) ? input.amount : 0).toFixed(2),
    counterparty: null as string | null,
    ruleCodes: JSON.stringify([CUSTOMER_REPORT_RULE]),
    score: REVIEW_THRESHOLD,
    decision: "REVIEW" as const,
    signals: JSON.stringify({
      source: "support",
      ticketReference: input.ticketReference,
      issueType: input.issueType,
      transactionReference: input.transactionReference ?? null,
      note: (input.description ?? "").slice(0, NOTE_MAX),
    }),
    ipAddress: null as string | null,
  };
}
