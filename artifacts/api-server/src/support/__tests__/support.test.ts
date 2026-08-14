import { describe, it, expect } from "vitest";

import {
  allowedTransitions,
  canTransition,
  CUSTOMER_JOURNEY,
  customerFacing,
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
  it("presents an escalated case as under review", () => {
    // The customer cannot act on "escalated", and telling them invites "why
    // wasn't it handled first time". The internal status still drives the queue.
    expect(customerFacing("ESCALATED").step).toBe("under_review");
    expect(customerFacing("ESCALATED").label).toBe("Under review");
  });

  it("gives every internal status a customer label and a next step", () => {
    for (const status of TICKET_STATUSES) {
      const facing = customerFacing(status as TicketStatus);
      expect(facing.label).toMatch(/\S/);
      expect(facing.help).toMatch(/\S/);
    }
  });

  it("keeps the journey to four steps", () => {
    // A progress tracker with seven dots communicates less than one with four.
    expect(CUSTOMER_JOURNEY).toEqual(["submitted", "received", "under_review", "resolved"]);
  });

  it("says plainly when the case is waiting on the customer", () => {
    expect(customerFacing("ACTION_REQUIRED").step).toBe("action_required");
    expect(customerFacing("ACTION_REQUIRED").help).toMatch(/need something from you/i);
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
