/**
 * Verification gate tests.
 *
 * These are the tests I would want somebody to read before trusting this platform
 * with money, so each one says what would go wrong rather than what the code does.
 *
 * The organising question: what is the smallest lie a provider, an attacker, or our
 * own code could tell that would move a balance it should not?
 */
import { describe, expect, it } from "vitest";
import {
  type DeliveryClaim,
  type Expectation,
  gateAuthentication,
  gateDeduplication,
  matchVerifiedCollection,
} from "./verification.js";
import { fromDecimalString } from "../money/index.js";
import type { VerifiedCollection } from "../providers/types.js";

const ngn = (value: string) => fromDecimalString(value, "NGN");

const expectation: Expectation = {
  paymentPublicId: "pay_abc123",
  businessId: 42,
  environment: "sandbox",
  expectedAmount: ngn("5000.00"),
  currency: "NGN",
  amountSource: "payment_amount",
};

function verified(overrides: Partial<VerifiedCollection> = {}): VerifiedCollection {
  return {
    providerTransactionId: "4912345",
    reference: "PPC-abc123",
    providerSessionRef: "FLW-SESSION-REF",
    status: "successful",
    amount: ngn("5000.00"),
    amountCharged: ngn("5000.00"),
    providerFee: ngn("70.00"),
    method: "bank_transfer",
    paidAt: new Date("2026-06-10T17:48:49Z"),
    customerEmail: "payer@example.test",
    destinationAccountNumber: "7825036221",
    providerStatusRaw: "successful",
    declineReason: null,
    ...overrides,
  };
}

const claim = (overrides: Partial<DeliveryClaim> = {}): DeliveryClaim => ({
  providerEventId: "4912345",
  reportedAmount: ngn("5000.00"),
  environment: "sandbox",
  ...overrides,
});

describe("the happy path", () => {
  it("credits the verified amount when everything agrees", () => {
    const outcome = matchVerifiedCollection(verified(), expectation, claim());
    expect(outcome.kind).toBe("credit");
    if (outcome.kind === "credit") {
      expect(outcome.amount.minor).toBe(500_000);
      expect(outcome.discrepancies).toEqual([]);
    }
  });

  it("credits the verified figure, never the webhook's", () => {
    /*
     * The single most important assertion in this file.
     *
     * A delivery claiming ₦900,000 against a verified ₦5,000 must credit ₦5,000. The
     * consumer platform in this repository fell back to the webhook body's amount when
     * the verify carried none, which meant an attacker-chosen figure won precisely
     * when verification had nothing to say.
     */
    const outcome = matchVerifiedCollection(
      verified(),
      expectation,
      claim({ reportedAmount: ngn("900000.00") }),
    );
    expect(outcome.kind).toBe("credit");
    if (outcome.kind === "credit") expect(outcome.amount.minor).toBe(500_000);
  });

  it("credits without a delivery at all", () => {
    // The reconciliation path. A payment found by reading the provider's own list has
    // no webhook, and must still be creditable — that is the whole point of the sweep.
    const outcome = matchVerifiedCollection(verified(), expectation, null);
    expect(outcome.kind).toBe("credit");
  });
});

describe("a webhook that disagrees with the verify", () => {
  it("does not withhold the credit", () => {
    /*
     * Deliberately NOT fail-closed, and the reasoning matters.
     *
     * The verify is authoritative and the webhook is not. If a disagreement blocked
     * the credit, anyone who could guess a reference could stop a merchant being paid
     * by sending a wrong-amount delivery. Denial of settlement is a real attack, and
     * "fail closed" applied to a non-authoritative input is how you build it.
     */
    const outcome = matchVerifiedCollection(
      verified(),
      expectation,
      claim({ reportedAmount: ngn("1.00") }),
    );
    expect(outcome.kind).toBe("credit");
  });

  it("records the disagreement rather than discarding it", () => {
    // A persistent disagreement means either a provider defect or a forged delivery
    // that passed authentication. Both need to be visible.
    const outcome = matchVerifiedCollection(
      verified(),
      expectation,
      claim({ reportedAmount: ngn("1.00") }),
    );
    if (outcome.kind !== "credit") throw new Error("expected credit");
    expect(outcome.discrepancies.map((d) => d.kind)).toContain(
      "webhook_amount_disagrees_with_verify",
    );
    expect(outcome.discrepancies[0]!.detail).toContain("4912345");
  });

  it("ignores a claim in a different currency rather than comparing across them", () => {
    // Comparing two amounts in different currencies is meaningless; the money module
    // refuses it outright, so the comparison must be guarded rather than attempted.
    const outcome = matchVerifiedCollection(
      verified(),
      expectation,
      claim({ reportedAmount: fromDecimalString("5000.00", "USD") }),
    );
    expect(outcome.kind).toBe("credit");
    if (outcome.kind === "credit") {
      expect(outcome.discrepancies.map((d) => d.kind)).not.toContain(
        "webhook_amount_disagrees_with_verify",
      );
    }
  });
});

describe("an amount that does not match", () => {
  it("holds an underpayment instead of crediting either figure", () => {
    /*
     * Crediting the expected amount would credit money that is not there. Crediting
     * the received amount would mark a payment complete that is not, which for a
     * merchant shipping an order is the more expensive error.
     */
    const outcome = matchVerifiedCollection(
      verified({ amount: ngn("4999.99") }),
      expectation,
      claim({ reportedAmount: ngn("4999.99") }),
    );
    expect(outcome.kind).toBe("hold");
    if (outcome.kind === "hold") {
      expect(outcome.reason).toBe("underpaid");
      expect(outcome.detail).toContain("Shortfall 0.01");
    }
  });

  it("holds an overpayment, which is the tempting one to ignore", () => {
    /*
     * Crediting only the expected amount leaves the surplus in our balance with no
     * record. That is keeping a payer's money, it reconciles against nothing, and it
     * is invisible because every individual payment looks correct.
     */
    const outcome = matchVerifiedCollection(
      verified({ amount: ngn("5100.00") }),
      expectation,
      claim({ reportedAmount: ngn("5100.00") }),
    );
    expect(outcome.kind).toBe("hold");
    if (outcome.kind === "hold") {
      expect(outcome.reason).toBe("overpaid");
      expect(outcome.detail).toContain("Surplus 100.00");
    }
  });

  it("holds a one-kobo difference exactly as firmly as a large one", () => {
    /*
     * There is no tolerance parameter, on purpose. A tolerance is a systematic leak:
     * every payment inside the band silently loses or gains the difference, it accrues
     * in one party's favour, and nothing reports it because nothing considers it an
     * error. Since amounts are integer minor units there is also nothing to be
     * tolerant of — `moneyFromProvider` already refused anything it could not
     * represent exactly.
     */
    for (const amount of ["4999.99", "5000.01"]) {
      const outcome = matchVerifiedCollection(
        verified({ amount: ngn(amount) }),
        expectation,
        null,
      );
      expect(outcome.kind, amount).toBe("hold");
    }
  });

  it("names where the expectation came from", () => {
    /*
     * Because the expected amount is NOT always the payment amount. For a dynamic
     * virtual account the provider quotes the payer a fee-inclusive figure — ₦100
     * collected as ₦102 — and a mismatch report that did not say which figure it used
     * would send somebody looking for a provider bug that is not there.
     */
    const outcome = matchVerifiedCollection(
      verified({ amount: ngn("5000.00") }),
      {
        ...expectation,
        expectedAmount: ngn("5102.00"),
        amountSource: "provider_quoted_transfer_amount",
      },
      null,
    );
    expect(outcome.kind).toBe("hold");
    if (outcome.kind === "hold") {
      expect(outcome.detail).toContain("provider_quoted_transfer_amount");
      expect(outcome.detail).toContain("5102.00");
    }
  });
});

describe("a currency that does not match", () => {
  it("holds rather than converting", () => {
    // A cross-currency credit needs a rate we do not hold and have not been asked to
    // apply. Picking one would invent an exchange rate on somebody's money.
    const outcome = matchVerifiedCollection(
      verified({ amount: fromDecimalString("5000.00", "USD") }),
      expectation,
      null,
    );
    expect(outcome.kind).toBe("hold");
    if (outcome.kind === "hold") {
      expect(outcome.reason).toBe("currency_mismatch");
      expect(outcome.detail).toMatch(/rate we do not hold/);
    }
  });

  it("checks currency before amount", () => {
    // Otherwise the amount comparison would either throw or, worse, compare minor
    // units across currencies and find 5000 USD equal to 5000 NGN.
    const outcome = matchVerifiedCollection(
      verified({ amount: fromDecimalString("1.00", "USD") }),
      expectation,
      null,
    );
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.reason).toBe("currency_mismatch");
  });
});

describe("environment isolation at the boundary", () => {
  it("holds a delivery that arrived on the wrong environment's path", () => {
    /*
     * Row-level security isolates the two environments in the database, but that
     * isolation depends on the environment being asserted correctly at the boundary.
     * This is that assertion: a sandbox delivery must never credit a production
     * payment, even with a perfectly valid signature.
     */
    const outcome = matchVerifiedCollection(
      verified(),
      { ...expectation, environment: "production" },
      claim({ environment: "sandbox" }),
    );
    expect(outcome.kind).toBe("hold");
    if (outcome.kind === "hold") expect(outcome.reason).toBe("environment_mismatch");
  });

  it("holds rather than rejects, because a misroute must not be discarded", () => {
    // If this ever fires, something upstream is misconfigured. Dropping the delivery
    // would destroy the evidence needed to find it.
    const outcome = matchVerifiedCollection(
      verified(),
      { ...expectation, environment: "production" },
      claim({ environment: "sandbox" }),
    );
    expect(outcome.kind).not.toBe("reject");
  });
});

describe("a provider status that is not success", () => {
  it("rejects a decline and carries the reason", () => {
    const outcome = matchVerifiedCollection(
      verified({ status: "failed", declineReason: "Insufficient funds", providerStatusRaw: "failed" }),
      expectation,
      null,
    );
    expect(outcome.kind).toBe("reject");
    if (outcome.kind === "reject") {
      expect(outcome.reason).toBe("provider_declined");
      expect(outcome.detail).toContain("Insufficient funds");
    }
  });

  it("distinguishes pending from declined", () => {
    /*
     * They produce different merchant-facing statements. Telling a customer their
     * payment failed when it is merely in flight is a false statement we would then
     * have to retract, and it is the one a naive `status !== "successful" → failed`
     * check makes on every slow transfer.
     */
    const outcome = matchVerifiedCollection(
      verified({ status: "pending", providerStatusRaw: "pending" }),
      expectation,
      null,
    );
    expect(outcome.kind).toBe("reject");
    if (outcome.kind === "reject") {
      expect(outcome.reason).toBe("provider_pending");
      expect(outcome.detail).toMatch(/not a decision/);
      expect(outcome.detail).toMatch(/reconciliation sweep/);
    }
  });

  it("checks the status before the amount, so a declined payment is never an underpayment", () => {
    // A declined transaction commonly reports a zero or absent amount. Reporting that
    // as an underpayment would send an operator hunting for a payer error.
    const outcome = matchVerifiedCollection(
      verified({ status: "failed", amount: ngn("0.00"), providerStatusRaw: "failed" }),
      expectation,
      null,
    );
    if (outcome.kind !== "reject") throw new Error("expected reject");
    expect(outcome.reason).toBe("provider_declined");
  });
});

describe("the fee-inclusive collection case", () => {
  it("records the charged amount without treating it as a mismatch", () => {
    // Normal for a dynamic virtual account: the payer is charged more than settles.
    // It is information for fee reconciliation, not a problem.
    const outcome = matchVerifiedCollection(
      verified({ amountCharged: ngn("5102.00") }),
      expectation,
      claim(),
    );
    expect(outcome.kind).toBe("credit");
    if (outcome.kind === "credit") {
      expect(outcome.discrepancies.map((d) => d.kind)).toContain("charged_amount_exceeds_amount");
    }
  });
});

describe("gate 1, authentication", () => {
  it("passes an authenticated delivery", () => {
    expect(gateAuthentication({ authenticated: true }).kind).toBe("pass");
  });

  it("rejects without inspecting the body", () => {
    /*
     * Fails closed in every direction: absent signature, absent configured secret,
     * unrecognised scheme. There is no "assume valid because we cannot check", which
     * is the branch that gets added under deadline pressure when the signature scheme
     * is unconfirmed — and ours is (`FLW-WEBHOOK-SIG`).
     */
    const decision = gateAuthentication({ authenticated: false, reason: "No secret configured." });
    expect(decision.kind).toBe("reject");
    if (decision.kind === "reject") expect(decision.detail).toBe("No secret configured.");
  });

  it("still explains itself when the adapter gave no reason", () => {
    const decision = gateAuthentication({ authenticated: false });
    if (decision.kind !== "reject") throw new Error("expected reject");
    expect(decision.detail.length).toBeGreaterThan(0);
  });
});

describe("gate 2, deduplication", () => {
  it("passes an id it has not seen", () => {
    expect(gateDeduplication("4912345", false).kind).toBe("pass");
  });

  it("reports a redelivery as a duplicate, not an error", () => {
    // Providers redeliver as a matter of course. Treating that as an error means an
    // alert on every normal retry, and alerts nobody reads.
    expect(gateDeduplication("4912345", true).kind).toBe("duplicate");
  });

  it("refuses a delivery with no provider transaction id", () => {
    /*
     * Such a delivery cannot be deduplicated at all, so accepting it would permit an
     * unbounded number of credits from replaying one body. Rejected rather than held,
     * because the reconciliation sweep reads the provider's own list and needs no
     * delivery to find the inflow.
     */
    for (const id of ["", "   "]) {
      const decision = gateDeduplication(id, false);
      expect(decision.kind, JSON.stringify(id)).toBe("reject");
      if (decision.kind === "reject") expect(decision.detail).toMatch(/reconciliation sweep/);
    }
  });
});
