/**
 * A customer who asks for a human gets a case, and the two are linked.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT WAS MISSING
 * ─────────────────────────────────────────────────────────────────────────────
 * `support_handoffs.ticket_id` has existed since the table was created and **nothing
 * ever wrote to it**. So the handoff queue was a parallel universe: a customer who
 * explicitly asked to speak to somebody produced a row with no status transitions, no
 * SLA clock, no audit trail, and no presence in the admin Cases list. The escalation
 * the assistant judged for itself (`[HANDOVER]`) created a proper case; the one the
 * customer asked for out loud did not.
 *
 * Asserted against the source. The handler is raw `pool.query` against a table with no
 * Drizzle model, so exercising it needs a live database; what these tests protect is the
 * ORDERING and the FAILURE MODES, which is where the money and the evidence are.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const source = fs.readFileSync(path.resolve(__dirname, "../aiCentreRoutes.ts"), "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/**
 * Just the POST /api/support/handoff handler.
 *
 * Bounded by the NEXT route registration of any method, not by a specific one. Naming a
 * particular follow-on route made the slice silently swallow everything between the two
 * when another route was added in the gap — the first version of this file did exactly
 * that and its "never returns a ticket id" assertion was reading a different handler's
 * response entirely.
 */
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
    /*
     * The customer has already told us the assistant cannot help them. Landing in the
     * ordinary triage queue to be read later is the delay they were escaping.
     */
    expect(handler).toMatch(/TicketService\.escalate\(/);
  });

  it("writes the ticket id back onto the handoff row", () => {
    expect(handler).toMatch(/UPDATE support_handoffs SET ticket_id/);
  });
});

describe("ordering, because the handoff is the evidence", () => {
  it("inserts the handoff BEFORE attempting the ticket", () => {
    /*
     * The handoff row is the record that a customer asked for help, and the migration's
     * own comment says it must survive anything it references. If the ticket were created
     * first and the insert then failed, we would have a case nobody can trace back.
     */
    const insertAt = handler.indexOf("INSERT INTO support_handoffs");
    const ticketAt = handler.indexOf("TicketService.create");
    expect(insertAt).toBeGreaterThan(-1);
    expect(ticketAt).toBeGreaterThan(-1);
    expect(insertAt).toBeLessThan(ticketAt);
  });

  it("wraps the ticket work in its own try so it cannot fail the request", () => {
    /*
     * A failure to raise the case must not lose the handoff or error the customer. An
     * unlinked handoff is visibly unlinked in the admin queue and recoverable; a lost
     * handoff is neither.
     */
    const ticketAt = handler.indexOf("TicketService.create");
    const before = handler.slice(0, ticketAt);
    // The nearest enclosing try opens after the insert.
    const lastTry = before.lastIndexOf("try {");
    expect(lastTry).toBeGreaterThan(before.indexOf("INSERT INTO support_handoffs"));
    expect(handler).toMatch(/catch \(ticketErr\)/);
  });

  it("still answers 201 with the handoff reference when the ticket fails", () => {
    // The response is built outside the ticket try/catch.
    const respondAt = handler.lastIndexOf("res.status(201)");
    const catchAt = handler.indexOf("catch (ticketErr)");
    expect(catchAt).toBeGreaterThan(-1);
    expect(respondAt).toBeGreaterThan(catchAt);
  });
});

describe("the duplicate-request branch", () => {
  it("does not create a second ticket for somebody who taps twice", () => {
    /*
     * The `alreadyWaiting` path returns early and skips the INSERT, so a ticket already
     * exists. Creating another would put two cases in the agent queue for one customer.
     */
    const early = handler.slice(0, handler.indexOf("const reference = generateHandoffReference"));
    expect(early).toMatch(/alreadyWaiting: true/);
    expect(early).not.toMatch(/TicketService\.create/);
  });
});

describe("what the customer is told", () => {
  it("returns only the HO- handoff reference, never the case number", () => {
    /*
     * `lib/humanHandoffIntent.ts` argues that one action should produce one reference, so
     * the customer gets `HO-XXXXXX` and the `PP-` case stays internal. Returning both
     * would have somebody quoting the wrong one to an agent.
     */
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
    /*
     * Not the session's values. A mismatch between what somebody believes their details
     * are and what the account holds is the diagnostic; substituting our own record
     * erases it and leaves an agent with a request that looks fine.
     */
    expect(handler).toMatch(/Account number given/);
    expect(handler).toMatch(/Email given/);
  });

  it("carries the conversation into the case so it is not re-explained", () => {
    expect(handler).toMatch(/Conversation so far/);
  });

  it("names the handoff reference in the subject", () => {
    // So an agent looking at the Cases list can tie it back to the handoff queue.
    expect(handler).toMatch(/Customer requested a human \(\$\{reference\}\)/);
  });
});
