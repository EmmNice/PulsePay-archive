/**
 * Turning a customer's fraud report into a fraud investigation.
 *
 * ## Why this exists
 *
 * A fraud or unauthorised-transaction report is not an ordinary support ticket, and the
 * spec is explicit that it must not be handled like one. Until now such a report created
 * only a support case that was escalated to a human — it never reached the dedicated
 * fraud queue the compliance team actually investigates from, with its card-freeze,
 * account-restriction and review tooling.
 *
 * So when a fraud/unauthorised report is filed we ALSO open a fraud alert. The support
 * case still exists — it is how the customer follows their report and how we talk to them
 * — but the investigation happens in the fraud workflow, on the append-only `fraud_alerts`
 * / `fraud_alert_reviews` tables, reviewed with the existing outcomes and account actions.
 *
 * ## Why REVIEW and not BLOCK
 *
 * A customer report is a signal to LOOK, not an established fact. We must not act as though
 * fraud is confirmed before an investigator has established it — so the alert is recorded
 * at REVIEW, which places it in the queue for a human decision, and never auto-blocks the
 * account or the card. Any protective action (freeze, restrict) is a reviewer's call
 * through the existing, audited controls.
 *
 * This file is pure — no database import — so the shape of what we record is unit-tested
 * directly. The insert itself lives in `engine.ts` alongside the other alert writes.
 */

import { REVIEW_THRESHOLD } from "./thresholds.js";

/** The rule code that marks an alert as originating from a customer's own report. */
export const CUSTOMER_REPORT_RULE = "CUSTOMER_REPORT";

/**
 * The reports that open a fraud investigation: a fraud claim or an
 * unauthorised-transaction claim. Both live under the `security` category.
 */
export function isFraudReport(category: string, issueType: string): boolean {
  return category === "security" && (issueType === "fraud" || issueType === "unauthorised_transaction");
}

export interface CustomerReportAlertInput {
  userId: string;
  ticketReference: string;
  issueType: string;
  /** The customer's own words, so an investigator sees the claim without opening the case. */
  description?: string | null;
  /** The disputed transaction's public reference, when the report was filed from one. */
  transactionReference?: string | null;
  /** The disputed amount, when known. */
  amount?: number | null;
}

/** How much of the customer's description to carry onto the alert. */
const NOTE_MAX = 500;

/**
 * The exact row values for a customer-reported fraud alert. Pure, so it is asserted in a
 * test without a database. Mirrors the column set `recordAlert` writes, so the two alert
 * shapes stay compatible in the one table.
 */
export function buildCustomerReportAlert(input: CustomerReportAlertInput) {
  return {
    userId: input.userId,
    // Not tied to a specific wallet action — a report is about something that already
    // happened, not a payment being screened.
    walletId: null as number | null,
    action: CUSTOMER_REPORT_RULE,
    amount: (input.amount != null && Number.isFinite(input.amount) ? input.amount : 0).toFixed(2),
    counterparty: null as string | null,
    ruleCodes: JSON.stringify([CUSTOMER_REPORT_RULE]),
    // REVIEW, never BLOCK: a report is a reason to investigate, not a confirmed outcome.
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
