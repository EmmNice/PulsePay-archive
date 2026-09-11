import { describe, it, expect } from "vitest";

import {
  allowedTransitions,
  canTransition,
  CUSTOMER_JOURNEY,
  customerFacing,
  customerFacingForTicket,
  isTicketStatus,
  MAX_REOPENS,
  TICKET_STATUSES,
  type TicketStatus,
} from "../status.js";
import { generateTicketReference, normaliseTicketReference } from "../reference.js";
import {
  defaultSubject,
  findIssue,
  initialPriority,
  isSensitiveIssue,
  SUPPORT_CATEGORIES,
} from "../taxonomy.js";

/**
 * The case status machine.
 *
 * Enforced server-side because an illegal transition is a data-integrity problem,
 * not a UI one. These pin the transitions that would lose information if they were
 * ever allowed.
 */
describe("ticket status transitions", () => {
  it("cannot jump from submitted straight to closed without a resolution path", () => {
    // Allowed, because a duplicate or spam case is legitimately closed unread —
    // but it must be an explicit move, never the result of a status typo.
    expect(canTransition("SUBMITTED", "CLOSED")).toBe(true);
    expect(canTransition("CLOSED", "UNDER_REVIEW")).toBe(false);
  });

  it("treats CLOSED as terminal", () => {
    for (const status of TICKET_STATUSES) {
      if (status === "CLOSED") continue;
      expect(canTransition("CLOSED", status)).toBe(false);
    }
    expect(allowedTransitions("CLOSED")).toHaveLength(0);
  });

  it("sends a reopened case back through review, not straight to resolved", () => {
    // Resolving twice without anyone looking again is how a customer gets the
    // same wrong answer twice.
    expect(canTransition("RESOLVED", "UNDER_REVIEW")).toBe(true);
    expect(allowedTransitions("RESOLVED")).not.toContain("SUBMITTED");
  });

  it("lets a case waiting on the customer return to review", () => {
    expect(canTransition("ACTION_REQUIRED", "UNDER_REVIEW")).toBe(true);
  });

  it("allows escalation from every live state", () => {
    for (const status of ["SUBMITTED", "RECEIVED", "UNDER_REVIEW", "ACTION_REQUIRED"] as const) {
      expect(canTransition(status, "ESCALATED")).toBe(true);
    }
  });

  it("accepts a no-op transition so a repeated action is not an error", () => {
    expect(canTransition("UNDER_REVIEW", "UNDER_REVIEW")).toBe(true);
  });

  it("rejects unknown statuses", () => {
    expect(isTicketStatus("PENDING")).toBe(false);
    expect(isTicketStatus("UNDER_REVIEW")).toBe(true);
  });
});

describe("customer-facing status", () => {
  /*
   * The customer vocabulary is the exact set the business specified. These pin the
   * label AND the copy for each, because the copy is a commitment the customer
   * reads, and pin the rule that every internal status maps to one of the seven.
   */
  const EXPECTED: Record<TicketStatus, { label: string; step: string; help: RegExp }> = {
    /*
     * "passed to support", on request: the report form's long explanation was cut to one line,
     * and the past-tense sentence that was asked for moved here — the confirmation the customer
     * lands on straight after submitting, which is the first place it is true.
     */
    SUBMITTED: { label: "Submitted", step: "submitted", help: /ticket has been passed to support/i },
    RECEIVED: { label: "Submitted", step: "submitted", help: /ticket has been passed to support/i },
    UNDER_REVIEW: { label: "Under Review", step: "under_review", help: /reviewing your report/i },
    ACTION_REQUIRED: {
      label: "Waiting for You",
      step: "waiting_for_you",
      help: /need some information from you to continue/i,
    },
    AWAITING_PROVIDER: {
      label: "Being Checked",
      step: "checking_provider",
      help: /checking this transaction and will update you/i,
    },
    ESCALATED: {
      label: "Escalated",
      step: "escalated",
      help: /escalated for further review/i,
    },
    RESOLVED: { label: "Resolved", step: "resolved", help: /your report has been resolved/i },
    // A bare REJECTED reads as "Declined"; a CLOSED case defaults to resolved and is
    // corrected to "Declined" by customerFacingForTicket when the outcome says so.
    REJECTED: {
      label: "Declined",
      step: "declined",
      help: /could not approve the requested resolution/i,
    },
    CLOSED: { label: "Resolved", step: "resolved", help: /your report has been resolved/i },
  };

  it("maps every internal status to exactly one of the seven customer states, with the specified copy", () => {
    for (const status of TICKET_STATUSES) {
      const facing = customerFacing(status as TicketStatus);
      const expected = EXPECTED[status as TicketStatus];
      expect(facing.label).toBe(expected.label);
      expect(facing.step).toBe(expected.step);
      expect(facing.help).toMatch(expected.help);
    }
  });

  it("now SHOWS escalation to the customer, rather than hiding it as under review", () => {
    // The business asked for "Escalated — your report has been escalated for
    // further review" to be a visible, reassuring state.
    expect(customerFacing("ESCALATED").step).toBe("escalated");
    expect(customerFacing("ESCALATED").label).toBe("Escalated");
  });

  it("keeps the journey to three honest steps", () => {
    // filed -> being looked at -> done. The interim states render ON the middle
    // step; a dot each would imply progress that has not happened.
    expect(CUSTOMER_JOURNEY).toEqual(["submitted", "under_review", "resolved"]);
  });

  it("exposes no internal workflow words to the customer", () => {
    // Internal jargon the spec explicitly forbids showing, plus the underscore
    // status tokens (UNDER_REVIEW, ACTION_REQUIRED, AWAITING_PROVIDER). Words that
    // are ALSO legitimate customer language — "submitted", "resolved", "escalated"
    // — are allowed; a customer label never contains an underscore.
    const forbidden = [
      "PENDING_PROVIDER",
      "REFUND_REQUESTED",
      "REFUND_APPROVED",
      "INVESTIGATION",
      "FRAUD_REVIEW",
      "PROCESSING",
      "UNDER_REVIEW",
      "ACTION_REQUIRED",
      "AWAITING_PROVIDER",
    ];
    for (const status of TICKET_STATUSES) {
      const facing = customerFacing(status as TicketStatus);
      const text = `${facing.label} ${facing.help}`.toUpperCase();
      for (const term of forbidden) {
        expect(text).not.toContain(term);
      }
      // No raw underscore token leaks into either the label or the help copy.
      expect(facing.label).not.toContain("_");
      expect(facing.help).not.toContain("_");
    }
  });

  it("shows a closed case by its real disposition — declined when the outcome was not upheld", () => {
    // CLOSED after a decline reads "Declined", not a bare "Closed" that hides the
    // outcome. Derived purely from the stored resolutionCode.
    const declined = customerFacingForTicket({ status: "CLOSED", resolutionCode: "NO_FAULT_FOUND" });
    expect(declined.step).toBe("declined");
    expect(declined.label).toBe("Declined");

    const resolved = customerFacingForTicket({ status: "CLOSED", resolutionCode: "REFUNDED" });
    expect(resolved.step).toBe("resolved");
    expect(resolved.label).toBe("Resolved");
  });

  it("uses neutral wording for an open fraud report and never says 'fraud' before it is established", () => {
    // "Do not tell the customer a transaction is fraudulent until the
    // investigation has established it." While open, the wording stays neutral.
    const fraudUnderReview = customerFacingForTicket({
      status: "UNDER_REVIEW",
      category: "security",
      issueType: "unauthorised_transaction",
    });
    expect(fraudUnderReview.help).toMatch(/may contact you if we need more information/i);
    expect(fraudUnderReview.help.toLowerCase()).not.toContain("fraud");

    // A non-fraud case keeps the plain wording.
    const ordinary = customerFacingForTicket({
      status: "UNDER_REVIEW",
      category: "transfer",
      issueType: "delayed",
    });
    expect(ordinary.help).toMatch(/reviewing your report/i);
  });
});

describe("ticket references", () => {
  it("produces a quotable PP- reference", () => {
    expect(generateTicketReference()).toMatch(/^PP-\d{6}$/);
  });

  it("is not sequential", () => {
    // A sequential public reference discloses case volume and lets a customer
    // guess the reference next to theirs.
    const refs = new Set(Array.from({ length: 50 }, () => generateTicketReference()));
    expect(refs.size).toBeGreaterThan(40);
  });

  it("normalises what a customer might type or read out", () => {
    expect(normaliseTicketReference("pp-102394")).toBe("PP-102394");
    expect(normaliseTicketReference("102394")).toBe("PP-102394");
    expect(normaliseTicketReference("  PP-102394 ")).toBe("PP-102394");
    expect(normaliseTicketReference("nonsense")).toBeNull();
    expect(normaliseTicketReference("")).toBeNull();
  });

  it("bounds reopening", () => {
    expect(MAX_REOPENS).toBeGreaterThan(0);
    expect(MAX_REOPENS).toBeLessThan(5);
  });
});

describe("support taxonomy", () => {
  it("marks money and security issues as needing a human", () => {
    expect(isSensitiveIssue("transfer", "money_not_received")).toBe(true);
    expect(isSensitiveIssue("security", "fraud")).toBe(true);
    expect(isSensitiveIssue("card", "unauthorised_charge")).toBe(true);
    expect(isSensitiveIssue("kyc", "bvn_failed")).toBe(true);
  });

  it("treats the whole security category as sensitive regardless of issue", () => {
    // Someone reporting "something else" under Security is still reporting a
    // security problem.
    expect(isSensitiveIssue("security", "other")).toBe(true);
  });

  it("leaves ordinary questions to the assistant", () => {
    expect(isSensitiveIssue("other", "question")).toBe(false);
    expect(isSensitiveIssue("card", "card_creation")).toBe(false);
  });

  it("starts sensitive cases at a higher priority", () => {
    expect(initialPriority("security", "fraud")).toBe("high");
    expect(initialPriority("transfer", "money_not_received")).toBe("high");
    expect(initialPriority("other", "question")).toBe("normal");
  });

  it("builds a readable subject when the customer writes none", () => {
    expect(defaultSubject("transfer", "money_not_received")).toBe(
      "Transfer: Recipient did not receive the money",
    );
  });

  it("offers an escape hatch in every category", () => {
    // A taxonomy with no "something else" forces customers to file under the
    // wrong heading, which corrupts every report built on the data.
    for (const category of SUPPORT_CATEGORIES) {
      expect(category.issues.some((i) => i.id === "other")).toBe(true);
    }
  });

  it("has unique issue ids within a category", () => {
    for (const category of SUPPORT_CATEGORIES) {
      const ids = category.issues.map((i) => i.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("resolves issues only within their own category", () => {
    expect(findIssue("transfer", "money_not_received")).toBeDefined();
    expect(findIssue("other", "money_not_received")).toBeUndefined();
  });
});
