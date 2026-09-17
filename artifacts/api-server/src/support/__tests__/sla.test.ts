/**
 * Support SLA tests.
 *
 * ## What did not exist
 *
 * No first-response target, no resolution target, no breach flag, no report. The
 * only commitments were prose buried in email copy — a dispute email promised
 * "24–72 hours" — with nothing measuring either. So a customer could not see when
 * to expect a reply, and nobody could answer "how many cases are overdue right
 * now", which is the first question a complaint-handling function is judged on.
 *
 * The two decisions worth pinning are both about honesty:
 *
 *  - an AI reply does NOT satisfy first response, because counting it would let the
 *    SLA read green while nobody had looked at the case;
 *  - reprioritising re-derives deadlines from the ORIGINAL creation time, because
 *    restarting the clock would erase the wait the customer had already had.
 */

import { describe, it, expect } from "vitest";
import {
  SLA_TARGETS,
  TICKET_PRIORITIES,
  DUE_SOON_MINUTES,
  slaFor,
  deadlinesFor,
  evaluateSla,
  customerCaseAgeMessage,
  isTicketPriority,
} from "../sla";

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const now = new Date("2026-08-14T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("targets", () => {
  it("gets tighter as priority rises", () => {
    // A monotonic ladder, so no priority is accidentally more relaxed than a
    // lower one — which would make the whole scale meaningless.
    const order = ["low", "normal", "high", "urgent"] as const;
    for (let i = 1; i < order.length; i++) {
      expect(SLA_TARGETS[order[i]].firstResponseHours)
        .toBeLessThan(SLA_TARGETS[order[i - 1]].firstResponseHours);
      expect(SLA_TARGETS[order[i]].resolutionHours)
        .toBeLessThanOrEqual(SLA_TARGETS[order[i - 1]].resolutionHours);
    }
  });

  it("gives urgent a one-hour first response", () => {
    // The cases that reach urgent are unauthorised card use, account takeover and
    // money already gone — the damage grows while the case waits.
    expect(SLA_TARGETS.urgent.firstResponseHours).toBe(1);
  });

  it("always resolves later than it first responds", () => {
    for (const p of TICKET_PRIORITIES) {
      expect(SLA_TARGETS[p].resolutionHours).toBeGreaterThan(SLA_TARGETS[p].firstResponseHours);
    }
  });

  it("falls back to normal for an unknown or missing priority", () => {
    expect(slaFor(undefined)).toEqual(SLA_TARGETS.normal);
    expect(slaFor("banana")).toEqual(SLA_TARGETS.normal);
    expect(isTicketPriority("banana")).toBe(false);
  });

  it("states the target in words, so the promise and the measurement are one number", () => {
    expect(SLA_TARGETS.urgent.label).toContain("1 hour");
    expect(SLA_TARGETS.normal.label).toContain("24");
  });
});

describe("deadlines", () => {
  it("computes both deadlines from the given time", () => {
    const d = deadlinesFor("high", now);
    expect(d.firstResponseDueAt.getTime()).toBe(now.getTime() + 4 * HOUR);
    expect(d.resolutionDueAt.getTime()).toBe(now.getTime() + 48 * HOUR);
  });
});

describe("evaluating an open case", () => {
  const base = { status: "UNDER_REVIEW" as const, priority: "normal" };

  it("is ON_TIME well inside the target", () => {
    const sla = evaluateSla({ ...base, createdAt: ago(1 * HOUR) }, now);
    expect(sla.state).toBe("ON_TIME");
    expect(sla.responded).toBe(false);
    expect(sla.firstResponseBreached).toBe(false);
  });

  it("is DUE_SOON just before the deadline", () => {
    const created = ago(24 * HOUR - (DUE_SOON_MINUTES - 5) * MIN);
    expect(evaluateSla({ ...base, createdAt: created }, now).state).toBe("DUE_SOON");
  });

  it("is BREACHED once the first-response deadline passes unmet", () => {
    const sla = evaluateSla({ ...base, createdAt: ago(25 * HOUR) }, now);
    expect(sla.state).toBe("BREACHED");
    expect(sla.firstResponseBreached).toBe(true);
    expect(sla.minutesToFirstResponse).toBeLessThan(0);
  });

  it("stops the first-response clock once a human replies", () => {
    const sla = evaluateSla(
      { ...base, createdAt: ago(30 * HOUR), firstRespondedAt: ago(20 * HOUR) },
      now,
    );
    expect(sla.responded).toBe(true);
    expect(sla.firstResponseBreached).toBe(false);
    expect(sla.minutesToFirstResponse).toBeNull();
    // The resolution deadline is what remains to act on.
    expect(sla.nextDueAt?.getTime()).toBe(ago(30 * HOUR).getTime() + 120 * HOUR);
  });

  it("breaches on resolution when a replied-to case drags on", () => {
    const sla = evaluateSla(
      { ...base, createdAt: ago(130 * HOUR), firstRespondedAt: ago(129 * HOUR) },
      now,
    );
    expect(sla.resolutionBreached).toBe(true);
    expect(sla.state).toBe("BREACHED");
  });

  it("reports MET once resolved or closed, and stops chasing", () => {
    for (const status of ["RESOLVED", "CLOSED"]) {
      const sla = evaluateSla({ ...base, status, createdAt: ago(500 * HOUR) }, now);
      expect(sla.state).toBe("MET");
      expect(sla.nextDueAt).toBeNull();
      expect(sla.resolutionBreached).toBe(false);
    }
  });

  it("honours a stored deadline over a recomputed one", () => {
    // Stored deadlines are what keep a case opened under one promise from being
    // retroactively judged against a later, tighter one.
    const sla = evaluateSla(
      {
        ...base,
        createdAt: ago(100 * HOUR),
        firstResponseDueAt: new Date(now.getTime() + 5 * HOUR),
      },
      now,
    );
    expect(sla.firstResponseBreached).toBe(false);
    expect(sla.state).toBe("ON_TIME");
  });

  it("respects the tighter target after an escalation raises priority", () => {
    const created = ago(5 * HOUR);
    // normal: still inside 24h. urgent: an hour was blown four hours ago.
    expect(evaluateSla({ ...base, priority: "normal", createdAt: created }, now).firstResponseBreached).toBe(false);
    expect(evaluateSla({ ...base, priority: "urgent", createdAt: created }, now).firstResponseBreached).toBe(true);
  });
});

describe("what the customer is told", () => {
  /*
   * These three used to assert the OPPOSITE — that the message quoted "24", counted down in
   * minutes, and said "we haven't replied within our target time". That was the behaviour,
   * and it was wrong for this product.
   *
   * PulsePay is powered by a bank. A duplicate bill charge, a stuck NUBAN credit, a failed
   * disbursement — those are resolved on 9PSB's queue, not ours. Quoting four hours on
   * somebody else's work manufactures a second complaint on top of the one the customer
   * arrived with, and the customer in the report was reading exactly that promise while their
   * case sat with the bank.
   *
   * The internal SLA is untouched: `evaluateSla` still measures it and the breach watcher
   * still fires, because knowing a case is late is how support leads do their job. What the
   * CUSTOMER is told is now only what we can guarantee.
   */
  it("never quotes a reply time, because the queue is not always ours", () => {
    for (const priority of ["urgent", "high", "normal", "low"] as const) {
      const msg = customerCaseAgeMessage({ status: "RECEIVED", priority, createdAt: ago(1 * HOUR) }, now);
      expect(msg, priority).not.toMatch(/\b\d+\s*(hour|hours|minute|minutes)\b/i);
      expect(msg, priority).not.toMatch(/we aim to reply|within \d/i);
    }
  });

  it("promises only what it can keep — that every update appears in the app", () => {
    const msg = customerCaseAgeMessage({ status: "RECEIVED", priority: "normal", createdAt: ago(1 * HOUR) }, now);
    expect(msg).toMatch(/update/i);
  });

  it("does not count down in minutes as a deadline approaches", () => {
    const msg = customerCaseAgeMessage({ status: "RECEIVED", priority: "urgent", createdAt: ago(35 * MIN) }, now);
    expect(msg).not.toMatch(/minutes/);
  });

  it("says it is waiting on the customer when it is", () => {
    const msg = customerCaseAgeMessage({ status: "ACTION_REQUIRED", priority: "normal", createdAt: ago(2 * HOUR) }, now);
    expect(msg).toMatch(/waiting for your reply/i);
  });

  it("does not tell the customer about the breach in SLA language", () => {
    // Internal terminology in a customer message invites a complaint about the
    // complaint.
    const msg = customerCaseAgeMessage({ status: "UNDER_REVIEW", priority: "high", createdAt: ago(99 * HOUR) }, now);
    expect(msg.toLowerCase()).not.toContain("sla");
    expect(msg.toLowerCase()).not.toContain("breach");
  });

  it("acknowledges a slow case rather than pretending it is fine", () => {
    // Still acknowledged — dropping the target does not mean dropping the honesty. It just
    // no longer implies we had a deadline of our own that we missed.
    const msg = customerCaseAgeMessage(
      { status: "UNDER_REVIEW", priority: "normal", createdAt: ago(200 * HOUR), firstRespondedAt: ago(199 * HOUR) },
      now,
    );
    expect(msg).toMatch(/longer than usual/i);
    expect(msg).toMatch(/prioritised/i);
  });
});

describe("an AI reply does not count as a first response", () => {
  it("leaves the case awaiting a human", () => {
    /*
     * The rule lives in TicketService.addMessage: only `agent` sets
     * firstRespondedAt. Asserted here at the model level too — a case where
     * PulseAssist answered and no human ever looked must still read as awaiting
     * first response, or the SLA measures the robot's diligence.
     */
    const aiOnly = evaluateSla(
      { status: "UNDER_REVIEW", priority: "high", createdAt: ago(9 * HOUR), firstRespondedAt: null },
      now,
    );
    expect(aiOnly.responded).toBe(false);
    expect(aiOnly.firstResponseBreached).toBe(true);
  });

  it("is enforced in the service, not just described here", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "TicketService.ts"), "utf8");
    // The guard must key on 'agent' and be conditional on it not already being set,
    // so a second agent reply cannot move the timestamp and erase a breach.
    expect(src).toMatch(/authorType === "agent"[\s\S]{0,80}!existing\.firstRespondedAt/);
  });
});
