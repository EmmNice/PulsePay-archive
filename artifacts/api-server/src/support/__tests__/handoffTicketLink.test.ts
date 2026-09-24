import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const source = fs.readFileSync(path.resolve(__dirname, "../aiCentreRoutes.ts"), "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const handler = (() => {
  const at = code.indexOf('app.post("/api/support/handoff"');
  expect(at).toBeGreaterThan(-1);
  const rest = code.slice(at + 10);
  const next = rest.search(/\bapp\.(get|post|patch|put|delete)\(/);
  return next > -1 ? rest.slice(0, next) : rest;
})();

describe("a case is raised and linked", () => {
  it("creates a ticket", () => {
    expect(handler).toMatch(/TicketService\.create\(/);
  });

  it("escalates it immediately rather than leaving it in triage", () => {
    expect(handler).toMatch(/TicketService\.escalate\(/);
  });

  it("writes the ticket id back onto the handoff row", () => {
    expect(handler).toMatch(/UPDATE support_handoffs SET ticket_id/);
  });
});

describe("ordering, because the handoff is the evidence", () => {
  it("inserts the handoff BEFORE attempting the ticket", () => {
    const insertAt = handler.indexOf("INSERT INTO support_handoffs");
    const ticketAt = handler.indexOf("TicketService.create");
    expect(insertAt).toBeGreaterThan(-1);
    expect(ticketAt).toBeGreaterThan(-1);
    expect(insertAt).toBeLessThan(ticketAt);
  });

  it("wraps the ticket work in its own try so it cannot fail the request", () => {
    const ticketAt = handler.indexOf("TicketService.create");
    const before = handler.slice(0, ticketAt);
    const lastTry = before.lastIndexOf("try {");
    expect(lastTry).toBeGreaterThan(before.indexOf("INSERT INTO support_handoffs"));
    expect(handler).toMatch(/catch \(ticketErr\)/);
  });

  it("still answers 201 with the handoff reference when the ticket fails", () => {
    const respondAt = handler.lastIndexOf("res.status(201)");
    const catchAt = handler.indexOf("catch (ticketErr)");
    expect(catchAt).toBeGreaterThan(-1);
    expect(respondAt).toBeGreaterThan(catchAt);
  });
});

describe("the duplicate-request branch", () => {
  it("does not create a second ticket for somebody who taps twice", () => {
    const early = handler.slice(0, handler.indexOf("const reference = generateHandoffReference"));
    expect(early).toMatch(/alreadyWaiting: true/);
    expect(early).not.toMatch(/TicketService\.create/);
  });
});

describe("what the customer is told", () => {
  it("returns only the HO- handoff reference, never the case number", () => {
    const responses = handler.match(/res\.status\(20[01]\)\.json\(\{[\s\S]*?\}\)/g) ?? [];
    expect(responses.length).toBeGreaterThan(0);
    for (const r of responses) {
      expect(r).toMatch(/reference/);
      expect(r).not.toMatch(/ticketId|ticket_id|ticketReference/);
    }
  });
});

describe("the account details are the customer's own words", () => {
  it("puts the TYPED account number and email in the case description", () => {
    expect(handler).toMatch(/Account number given/);
    expect(handler).toMatch(/Email given/);
  });

  it("carries the conversation into the case so it is not re-explained", () => {
    expect(handler).toMatch(/Conversation so far/);
  });

  it("names the handoff reference in the subject", () => {
    expect(handler).toMatch(/Customer requested a human \(\$\{reference\}\)/);
  });
});
