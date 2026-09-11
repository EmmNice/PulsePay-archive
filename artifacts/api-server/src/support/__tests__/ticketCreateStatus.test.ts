import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A newly submitted ticket must present to the customer as "Submitted", not "Escalated".
 *
 * The create route used to call `TicketService.escalate(...)` on every ticket, which pushed a
 * brand-new report straight to ESCALATED. Reported consequences: the customer saw "Escalated"
 * the instant they submitted; fresh reports were buried under the escalated bucket instead of
 * showing as new; and an agent moving the case to "Under review" appeared to do nothing, because
 * Escalated and Under review share a step on the customer's tracker. This pins the fix so the
 * auto-escalate cannot return.
 */
const routes = readFileSync(join(__dirname, "..", "routes.ts"), "utf8");

/** The body of the customer create handler, from its route to the next route declaration. */
function createHandler(): string {
  const start = routes.indexOf('app.post("/api/support/tickets"');
  expect(start).toBeGreaterThan(-1);
  const end = routes.indexOf('app.get("/api/support/tickets"', start);
  expect(end).toBeGreaterThan(start);
  return routes.slice(start, end);
}

describe("customer ticket creation leaves the case as a fresh submission", () => {
  it("does not auto-escalate a newly created ticket", () => {
    expect(createHandler()).not.toContain("TicketService.escalate");
  });

  it("returns the created ticket as-is (RECEIVED → customer sees 'Submitted')", () => {
    expect(createHandler()).toContain("toCustomerTicket(ticket)");
  });
});
