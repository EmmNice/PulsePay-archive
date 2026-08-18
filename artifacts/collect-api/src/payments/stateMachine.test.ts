/**
 * State machine tests.
 *
 * Two kinds here, and the second matter more.
 *
 * The per-edge tests check that specific transitions behave. The INVARIANT tests
 * read the rule table itself and assert properties over all of it — "no edge into
 * success admits an admin action" rather than "this particular edge does not". The
 * difference is that an invariant keeps holding when somebody adds a rule next year,
 * and a per-edge test says nothing about rules that did not exist when it was
 * written. The dangerous change here is an added edge, not a modified one.
 */
import { describe, expect, it } from "vitest";
import {
  AUTHORITATIVE_EVIDENCE,
  EVIDENCE_KINDS,
  type EvidenceKind,
  IllegalTransitionError,
  PAYMENT_STATUSES,
  TRANSACTION_STATUSES,
  decidePaymentTransition,
  decideTransactionTransition,
  paymentRules,
  terminalPaymentStatuses,
  terminalTransactionStatuses,
  transactionRules,
} from "./stateMachine.js";

describe("the route into success", () => {
  it("accepts a server-to-server verify", () => {
    expect(decidePaymentTransition("pending", "succeeded", "provider_verified").kind).toBe("allowed");
    expect(decideTransactionTransition("pending", "successful", "provider_verified").kind).toBe(
      "allowed",
    );
  });

  it("accepts the reconciliation sweep", () => {
    // The only detection that does not require the provider to have successfully
    // called us. A payment that arrived while our webhook endpoint was down is
    // invisible to every other check.
    expect(decidePaymentTransition("pending", "succeeded", "provider_verified").kind).toBe("allowed");
    expect(decidePaymentTransition("pending", "succeeded", "reconciliation").kind).toBe("allowed");
  });

  it("refuses a merchant asking for it", () => {
    // Otherwise the API has an endpoint that credits a balance on request.
    const decision = decidePaymentTransition("pending", "succeeded", "merchant_intent");
    expect(decision.kind).toBe("forbidden");
    if (decision.kind === "forbidden") expect(decision.reason).toMatch(/merchant_intent/);
  });

  it("refuses an admin marking it paid", () => {
    /*
     * Deliberate, not an oversight.
     *
     * A support tool that can mark a payment paid is a fraud vector with a friendly
     * UI: no provider compromise needed, and the audit trail looks like ordinary
     * support work. Support can cancel, can fail, can annotate. It cannot manufacture
     * money.
     */
    for (const from of ["initialized", "pending", "processing", "expired"] as const) {
      expect(decidePaymentTransition(from, "succeeded", "admin_action").kind, from).toBe("forbidden");
    }
    expect(decideTransactionTransition("pending", "successful", "admin_action").kind).toBe(
      "forbidden",
    );
  });

  it("refuses provider_accepted, which is about a request and not about money", () => {
    // The provider answering `NEW` to an initiation is an acknowledgement. Reading it
    // as an outcome reports a payment as paid the instant it is queued.
    expect(decidePaymentTransition("pending", "succeeded", "provider_accepted").kind).toBe(
      "forbidden",
    );
  });

  it("refuses our own clock", () => {
    expect(decidePaymentTransition("pending", "succeeded", "expiry_sweep").kind).toBe("forbidden");
  });
});

describe("late arrivals", () => {
  it("lets a verified transfer rescue an expired payment", () => {
    /*
     * `expired` reads terminal and is not.
     *
     * A payer initiates at 14:59, the sweep expires at 15:00, the transfer settles at
     * 15:04. The money is in our account. If this edge did not exist the inflow could
     * never be attached to the payment it belongs to: it would sit unattributed while
     * the payer holds a debit and no receipt.
     */
    expect(decidePaymentTransition("expired", "succeeded", "provider_verified").kind).toBe("allowed");
    expect(decideTransactionTransition("expired", "successful", "reconciliation").kind).toBe(
      "allowed",
    );
  });

  it("does not let an expiry be undone by anything weaker", () => {
    for (const evidence of ["merchant_intent", "admin_action", "provider_accepted", "expiry_sweep"] as const) {
      expect(decidePaymentTransition("expired", "succeeded", evidence).kind, evidence).toBe(
        "forbidden",
      );
    }
  });

  it("permits a provider contradiction only through the sweep", () => {
    /*
     * `failed → succeeded` looks alarming and is the safe direction: it means the
     * provider has told us two different things, and refusing to record the second
     * does not make the money go away, it makes it untracked.
     *
     * Restricted to `reconciliation` so it cannot happen on the ordinary webhook
     * path, where a forged or replayed delivery would be the likelier cause.
     */
    expect(decidePaymentTransition("failed", "succeeded", "reconciliation").kind).toBe("allowed");
    expect(decidePaymentTransition("failed", "succeeded", "provider_verified").kind).toBe("forbidden");
  });
});

describe("reversal", () => {
  it("is a distinct state from a decline", () => {
    /*
     * A settled inflow clawed back by the sending bank did happen and was then
     * undone. Recording it as `failed` would be a false statement, and the ledger
     * needs both facts to reconcile — the credit and the reversal — not one fact
     * overwritten.
     */
    expect(decideTransactionTransition("successful", "reversed", "provider_verified").kind).toBe(
      "allowed",
    );
    expect(decideTransactionTransition("successful", "failed", "provider_verified").kind).toBe(
      "forbidden",
    );
  });

  it("is recorded on the financial record, not on the merchant's intent", () => {
    /*
     * A modelling decision worth stating: `payments` is the intent and `transactions`
     * is the authoritative financial record. The payer did pay, so the payment stays
     * `succeeded`; the money came back, so the transaction becomes `reversed`. The
     * payment machine therefore has no edge out of `succeeded` at all.
     */
    expect(terminalPaymentStatuses()).toContain("succeeded");
    expect(terminalTransactionStatuses()).not.toContain("successful");
  });

  it("cannot be reached without authoritative evidence", () => {
    for (const evidence of ["merchant_intent", "admin_action", "expiry_sweep", "provider_accepted"] as const) {
      expect(decideTransactionTransition("successful", "reversed", evidence).kind, evidence).toBe(
        "forbidden",
      );
    }
  });
});

describe("a repeated transition", () => {
  it("is a no-op, not an error", () => {
    /*
     * Providers redeliver. A second delivery for a payment already `succeeded` is
     * ordinary traffic, and collapsing it into `forbidden` would force a choice
     * between logging noise on every redelivery and swallowing genuinely illegal
     * transitions. The second is how an illegal transition becomes invisible.
     */
    const decision = decidePaymentTransition("succeeded", "succeeded", "provider_verified");
    expect(decision.kind).toBe("noop");
    if (decision.kind === "noop") expect(decision.reason).toMatch(/already/i);
  });

  it("is a no-op even on evidence that could never have produced the state", () => {
    // The point of the no-op is that nothing changes, so how the caller arrived is
    // irrelevant. Answering `forbidden` here would make a duplicate look like an
    // attack.
    expect(decidePaymentTransition("succeeded", "succeeded", "admin_action").kind).toBe("noop");
  });
});

describe("terminal states", () => {
  it("are derived from the table, never listed by hand", () => {
    // A hand-maintained list would keep claiming a state is terminal after somebody
    // adds an edge out of it.
    expect([...terminalPaymentStatuses()].sort()).toEqual(["cancelled", "succeeded"]);
    expect([...terminalTransactionStatuses()].sort()).toEqual(["cancelled", "reversed"]);
  });

  it("admit nothing at all", () => {
    for (const from of terminalPaymentStatuses()) {
      for (const to of PAYMENT_STATUSES) {
        if (to === from) continue;
        for (const evidence of EVIDENCE_KINDS) {
          expect(
            decidePaymentTransition(from, to, evidence).kind,
            `${from} → ${to} via ${evidence}`,
          ).toBe("forbidden");
        }
      }
    }
  });
});

describe("unknown values", () => {
  it("are forbidden rather than crashing", () => {
    // A status read from a database written by an older deployment must not throw on
    // the webhook path, because a throw there means the provider retries forever.
    const decision = decidePaymentTransition(
      "half_paid" as never,
      "succeeded",
      "provider_verified",
    );
    expect(decision.kind).toBe("forbidden");
    if (decision.kind === "forbidden") expect(decision.reason).toMatch(/not a payment status/);
  });

  it("are forbidden as a target too", () => {
    expect(decidePaymentTransition("pending", "settled" as never, "provider_verified").kind).toBe(
      "forbidden",
    );
  });
});

// ---------------------------------------------------------------------------
// Invariants over the whole table
// ---------------------------------------------------------------------------

describe("invariants that must survive a rule being added", () => {
  const successTargets = new Set(["succeeded", "successful"]);

  it("admits no path into success on non-authoritative evidence", () => {
    /*
     * THE LOAD-BEARING TEST IN THIS FILE.
     *
     * Every per-edge test above says something about an edge that exists today. This
     * one says something about every edge that will ever exist: if a future rule
     * lets a merchant, an admin, our clock, or a bare provider acknowledgement
     * produce a success, this fails. That is the assertion I actually want, because
     * the dangerous change is an ADDED rule and no per-edge test can see one.
     */
    const offenders: string[] = [];
    const check = (rules: { from: string; to: string; evidence: readonly EvidenceKind[] }[]) => {
      for (const rule of rules) {
        if (!successTargets.has(rule.to)) continue;
        for (const evidence of rule.evidence) {
          if (!AUTHORITATIVE_EVIDENCE.includes(evidence)) {
            offenders.push(`${rule.from} → ${rule.to} via ${evidence}`);
          }
        }
      }
    };
    check([...paymentRules()]);
    check([...transactionRules()]);
    expect(offenders).toEqual([]);
  });

  it("never lets an admin action produce a success or a reversal", () => {
    // Both are money-affecting claims. A human may cancel and may fail; neither
    // creates nor destroys a balance.
    const offenders = [...paymentRules(), ...transactionRules()]
      .filter((rule) => successTargets.has(rule.to) || rule.to === "reversed")
      .filter((rule) => rule.evidence.includes("admin_action"))
      .map((rule) => `${rule.from} → ${rule.to}`);
    expect(offenders).toEqual([]);
  });

  it("never lets the expiry sweep decide an outcome", () => {
    // The sweep knows only that time passed. It must be able to expire and nothing
    // else, or a clock becomes a source of financial truth.
    const offenders = [...paymentRules(), ...transactionRules()]
      .filter((rule) => rule.evidence.includes("expiry_sweep"))
      .filter((rule) => rule.to !== "expired")
      .map((rule) => `${rule.from} → ${rule.to}`);
    expect(offenders).toEqual([]);
  });

  it("declares admissible evidence for every edge, with no duplicates", () => {
    for (const rule of [...paymentRules(), ...transactionRules()]) {
      const label = `${rule.from} → ${rule.to}`;
      // An edge with no admissible evidence is unreachable, which makes it a lie
      // about what the machine supports.
      expect(rule.evidence.length, label).toBeGreaterThan(0);
      expect(new Set(rule.evidence).size, label).toBe(rule.evidence.length);
      expect(rule.note.trim(), label).not.toBe("");
    }
  });

  it("gives every edge in a machine its own note", () => {
    /*
     * The first version of this asserted a minimum note length, which is a proxy for
     * "explained" and measures nothing — a twenty-one character note passes and a
     * precise nineteen character one fails, as "A verified decline." did.
     *
     * Uniqueness catches an actual mistake: an edge added by copying a neighbour and
     * leaving the note describing the neighbour. That note is then actively
     * misleading, which is worse than a short one, and it is the failure a reviewer
     * skims past.
     */
    for (const rules of [paymentRules(), transactionRules()]) {
      const notes = rules.map((rule) => rule.note);
      const duplicated = notes.filter((note, index) => notes.indexOf(note) !== index);
      expect(duplicated).toEqual([]);
    }
  });

  it("has no duplicate or self-referential edges", () => {
    // A duplicate edge means `find` picks one arbitrarily and the other silently does
    // nothing, which is how an evidence restriction gets bypassed.
    for (const rules of [paymentRules(), transactionRules()]) {
      const seen = new Set<string>();
      for (const rule of rules) {
        const key = `${rule.from}→${rule.to}`;
        expect(seen.has(key), `duplicate edge ${key}`).toBe(false);
        seen.add(key);
        expect(rule.from, key).not.toBe(rule.to);
      }
    }
  });

  it("leaves no status unreachable", () => {
    // An unreachable status is either dead schema or a state the engine believes it
    // can write and cannot. Both are worth failing a build over.
    const reachable = (
      statuses: readonly string[],
      rules: readonly { from: string; to: string }[],
      initial: string,
    ) => {
      const seen = new Set([initial]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const rule of rules) {
          if (seen.has(rule.from) && !seen.has(rule.to)) {
            seen.add(rule.to);
            grew = true;
          }
        }
      }
      return statuses.filter((status) => !seen.has(status));
    };
    expect(reachable(PAYMENT_STATUSES, paymentRules(), "initialized")).toEqual([]);
    expect(reachable(TRANSACTION_STATUSES, transactionRules(), "created")).toEqual([]);
  });

  it("uses only declared evidence kinds", () => {
    for (const rule of [...paymentRules(), ...transactionRules()]) {
      for (const evidence of rule.evidence) {
        expect(EVIDENCE_KINDS).toContain(evidence);
      }
    }
  });
});

describe("the illegal transition error", () => {
  it("carries the machine, the edge and the evidence, not just a message", () => {
    // So the caller can log it structurally and an operator can find the rule.
    const error = new IllegalTransitionError({
      machine: "payment",
      from: "pending",
      to: "succeeded",
      evidence: "admin_action",
      reason: "not justified",
    });
    expect(error.detail.evidence).toBe("admin_action");
    expect(error.message).toContain("pending → succeeded");
    expect(error).toBeInstanceOf(Error);
  });
});
