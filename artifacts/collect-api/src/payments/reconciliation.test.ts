/**
 * Reconciliation classifier tests.
 *
 * Pure, so every category of disagreement is pinned without a database. The framing is
 * the original brief: detect missing, duplicated, reversed, and mismatched transactions.
 * Each test is one way the two sides can disagree and what we must notice.
 */
import { describe, expect, it } from "vitest";
import { type LocalRecord, type ProviderRecord, reconcile } from "./reconciliation.js";

const provider = (over: Partial<ProviderRecord> = {}): ProviderRecord => ({
  providerTransactionId: "flw_1",
  reference: "REF-1",
  amountMinor: 500_000,
  currency: "NGN",
  status: "successful",
  ...over,
});

const local = (over: Partial<LocalRecord> = {}): LocalRecord => ({
  transactionId: 1,
  businessId: 42,
  providerTransactionId: "flw_1",
  amountMinor: 500_000,
  currency: "NGN",
  status: "successful",
  ...over,
});

describe("when both sides agree", () => {
  it("matches and finds nothing", () => {
    const result = reconcile([provider()], [local()]);
    expect(result.matched).toBe(1);
    expect(result.findings).toEqual([]);
    expect(result.amountDeltaMinor).toBe(0);
  });
});

describe("money the provider has that we do not", () => {
  it("is missing_locally — the most serious finding", () => {
    /*
     * The provider confirms a successful transaction we have no successful record of.
     * Money arrived and was not credited; a merchant is owed and does not know it.
     */
    const result = reconcile([provider({ providerTransactionId: "flw_x" })], []);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.kind).toBe("missing_locally");
    expect(result.missingCount).toBe(1);
    // The delta is signed: the provider has ₦5,000 more than we do.
    expect(result.amountDeltaMinor).toBe(500_000);
  });

  it("is still missing_locally when we have a non-successful record", () => {
    // A pending or failed local record does not count as having credited it.
    const result = reconcile([provider()], [local({ status: "pending" })]);
    expect(result.findings[0]!.kind).toBe("missing_locally");
  });
});

describe("a success we hold that the provider does not confirm", () => {
  it("is missing_at_provider", () => {
    /*
     * We credited something the provider does not list. We may have credited a payment
     * that did not happen — serious in the opposite direction.
     */
    const result = reconcile([], [local()]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.kind).toBe("missing_at_provider");
    expect(result.findings[0]!.businessId).toBe(42);
    expect(result.amountDeltaMinor).toBe(-500_000);
  });
});

describe("a clawback", () => {
  it("is reversed when the provider now reports reversed for a success we hold", () => {
    const result = reconcile([provider({ status: "reversed" })], [local()]);
    expect(result.findings[0]!.kind).toBe("reversed");
    expect(result.reversedCount).toBe(1);
  });

  it("is reversed for a provider failed against a local success too", () => {
    const result = reconcile([provider({ status: "failed" })], [local()]);
    expect(result.findings[0]!.kind).toBe("reversed");
  });
});

describe("an amount disagreement", () => {
  it("is amount_mismatch, exact to the minor unit", () => {
    // One kobo is a mismatch. There is no tolerance, the same discipline as verification.
    const result = reconcile([provider({ amountMinor: 499_999 })], [local()]);
    expect(result.findings[0]!.kind).toBe("amount_mismatch");
    expect(result.amountMismatchCount).toBe(1);
    expect(result.findings[0]!.providerAmountMinor).toBe(499_999);
    expect(result.findings[0]!.localAmountMinor).toBe(500_000);
  });
});

describe("a duplicated provider listing", () => {
  it("is flagged as duplicate", () => {
    // The provider listed one id twice. Recorded so it cannot be mistaken for two payments.
    const result = reconcile([provider(), provider()], [local()]);
    expect(result.duplicateCount).toBe(1);
    expect(result.findings.some((f) => f.kind === "duplicate")).toBe(true);
  });
});

describe("scale and mix", () => {
  it("classifies a window with several kinds at once", () => {
    const providers = [
      provider({ providerTransactionId: "a" }),
      provider({ providerTransactionId: "b", amountMinor: 100 }),
      provider({ providerTransactionId: "c", status: "reversed" }),
      provider({ providerTransactionId: "d" }), // missing locally
    ];
    const locals = [
      local({ providerTransactionId: "a", transactionId: 1 }),
      local({ providerTransactionId: "b", transactionId: 2, amountMinor: 200 }), // mismatch
      local({ providerTransactionId: "c", transactionId: 3 }), // reversed
      local({ providerTransactionId: "e", transactionId: 5 }), // missing at provider
    ];
    const result = reconcile(providers, locals);
    expect(result.matched).toBe(1); // only "a"
    const kinds = result.findings.map((f) => f.kind).sort();
    expect(kinds).toEqual(["amount_mismatch", "missing_at_provider", "missing_locally", "reversed"]);
  });

  it("ignores a local record with no provider id", () => {
    // Never reached a provider outcome, so there is nothing to reconcile — the expiry
    // sweep's concern, not this one.
    const result = reconcile([], [local({ providerTransactionId: null, status: "pending" })]);
    expect(result.findings).toEqual([]);
    expect(result.localCount).toBe(0);
  });
});
