import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const routes = readFileSync(join(__dirname, "..", "routes.ts"), "utf8");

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
