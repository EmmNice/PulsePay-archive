/**
 * `analyseLedgerForWithdrawal` — the shared decision behind both the reconciler and the admin
 * issuer-view diagnostic.
 *
 * ## Why this is tested on its own
 *
 * It was extracted from the middle of the reconciler loop so that the diagnostic answering "did the
 * issuer approve this withdrawal?" uses the same rules that decide whether the customer gets paid. A
 * diagnostic with its own copy of the matching logic would eventually reassure an operator that a
 * withdrawal is matchable while the reconciler quietly disagrees — and the operator would believe the
 * screen.
 *
 * The reconciler's own suite already covers the OUTCOMES (credit, release, wait). What is only
 * testable here is the part the reconciler never returned: the per-entry REASON. That text is what an
 * operator reads when money is missing, so a wrong reason is worse than none.
 *
 * Pure function — no database, no network, no fixtures.
 */
import { describe, expect, it } from "vitest";

import { analyseLedgerForWithdrawal } from "../issuerLedgerMatch";

/** A withdrawal of $1 authorised at a known instant. */
const AUTHORISED_AT = new Date("2026-09-09T12:00:00.000Z");
const row = (over: Partial<Record<string, unknown>> = {}) => ({
  amount: "1",
  createdAt: AUTHORISED_AT,
  providerTransactionId: null as string | null,
  ...over,
});

const entry = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "txn-1",
  status: "SUCCESS",
  amount: 1,
  category: "WITHDRAW",
  date: "2026-09-09T12:00:30.000Z",
  ...over,
});

describe("matching by the issuer's transaction id", () => {
  it("matches the recorded id exactly, and says nothing about it", () => {
    const a = analyseLedgerForWithdrawal(row({ providerTransactionId: "txn-9" }), [
      entry({ id: "txn-1" }),
      entry({ id: "txn-9" }),
    ]);
    expect(a.match?.id).toBe("txn-9");
    expect(a.matchedBy).toBe("id");
    expect(a.ambiguous).toBe(false);
    // An exact id match needs no justification; the other entry needs one.
    // The verdict is asserted as well as the reasons — checking only `reasons: []` let a mutation
    // that labelled the matched entry "rejected" pass, because a rejected entry can also have none.
    expect(a.entries.find((e) => e.id === "txn-9")!.verdict).toBe("match");
    expect(a.entries.find((e) => e.id === "txn-9")!.reasons).toEqual([]);
    expect(a.entries.find((e) => e.id === "txn-1")!.verdict).toBe("rejected");
    expect(a.entries.find((e) => e.id === "txn-1")!.reasons[0]).toMatch(/authorised as issuer transaction txn-9/);
  });

  it("does NOT fall back to category matching when a recorded id is absent from the ledger", () => {
    /*
     * The deliberate asymmetry. A recorded id the issuer does not know about is a discrepancy to
     * investigate, not permission to match something else that happens to be the right shape.
     */
    const a = analyseLedgerForWithdrawal(row({ providerTransactionId: "txn-missing" }), [entry()]);
    expect(a.match).toBeUndefined();
    expect(a.ambiguous).toBe(false);
    expect(a.entries[0].verdict).toBe("rejected");
  });
});

describe("matching by the provider's own category, when no id was recorded", () => {
  it("matches a lone withdrawal-category entry of a consistent amount", () => {
    const a = analyseLedgerForWithdrawal(row(), [entry()]);
    expect(a.match?.id).toBe("txn-1");
    expect(a.matchedBy).toBe("category");
    expect(a.entries[0].verdict).toBe("match");
  });

  it("refuses ordinary card spend, and says why in the customer's terms", () => {
    // The whole reason `category` had to be carried through the DTO: a purchase and a withdrawal both
    // arrive as a DEBIT, and paying out on a purchase invents money.
    const a = analyseLedgerForWithdrawal(row(), [entry({ category: "Transaction" })]);
    expect(a.match).toBeUndefined();
    expect(a.entries[0].reasons[0]).toMatch(/not a withdrawal/);
    expect(a.entries[0].reasons[0]).toMatch(/money they spent/);
  });

  it("treats a missing category as 'cannot tell', never as 'probably'", () => {
    const a = analyseLedgerForWithdrawal(row(), [entry({ category: null })]);
    expect(a.match).toBeUndefined();
    expect(a.entries[0].reasons[0]).toMatch(/did not say what kind of movement/);
  });

  it("refuses an amount larger than what left the card", () => {
    const a = analyseLedgerForWithdrawal(row(), [entry({ amount: 5 })]);
    expect(a.match).toBeUndefined();
    expect(a.entries[0].reasons.some((r) => /not consistent/.test(r))).toBe(true);
  });

  it("accepts an amount smaller than expected, because the issuer deducts its own fee", () => {
    const a = analyseLedgerForWithdrawal(row(), [entry({ amount: 0.95 })]);
    expect(a.match?.amount).toBe(0.95);
  });

  it("refuses an entry dated before the withdrawal was authorised", () => {
    // Otherwise last month's withdrawal of the same size settles this one.
    const a = analyseLedgerForWithdrawal(row(), [
      entry({ date: "2026-08-09T12:00:00.000Z" }),
    ]);
    expect(a.match).toBeUndefined();
    expect(a.entries[0].reasons.some((r) => /dated before/.test(r))).toBe(true);
  });

  it("allows a minute of clock skew, because the provider timestamps on its side", () => {
    const a = analyseLedgerForWithdrawal(row(), [
      entry({ date: new Date(AUTHORISED_AT.getTime() - 30_000).toISOString() }),
    ]);
    expect(a.match).toBeDefined();
  });

  it("keeps an entry whose date is unusable rather than discarding it on a formatting detail", () => {
    const a = analyseLedgerForWithdrawal(row(), [entry({ date: "not a date" })]);
    expect(a.match).toBeDefined();
  });

  it("refuses to choose between two indistinguishable withdrawals", () => {
    /*
     * The condition that stops one credit being applied twice. Both entries are genuinely valid
     * candidates, so the honest answer is that a human must decide.
     */
    const a = analyseLedgerForWithdrawal(row(), [entry({ id: "a" }), entry({ id: "b" })]);
    expect(a.match).toBeUndefined();
    expect(a.ambiguous).toBe(true);
    expect(a.candidates.length).toBe(2);
    expect(a.entries.every((e) => e.verdict === "candidate")).toBe(true);
  });

  it("reports every reason an entry failed, not just the first", () => {
    // An operator diagnosing a stuck withdrawal should not have to fix one thing to discover the next.
    const a = analyseLedgerForWithdrawal(row(), [
      entry({ category: "Transaction", amount: 99, date: "2026-01-01T00:00:00.000Z" }),
    ]);
    expect(a.entries[0].reasons.length).toBe(3);
  });

  it("says nothing matched when the ledger is empty", () => {
    const a = analyseLedgerForWithdrawal(row(), []);
    expect(a.match).toBeUndefined();
    expect(a.ambiguous).toBe(false);
    expect(a.entries).toEqual([]);
  });
});

describe("the shape the diagnostic renders", () => {
  it("normalises status to upper case, so a screen never shows two spellings", () => {
    const a = analyseLedgerForWithdrawal(row(), [entry({ status: "success" })]);
    expect(a.entries[0].status).toBe("SUCCESS");
  });

  it("reports a non-numeric amount as null rather than NaN", () => {
    // `NaN` serialises to `null` in JSON anyway; being explicit keeps the contract honest.
    const a = analyseLedgerForWithdrawal(row(), [entry({ amount: undefined })]);
    expect(a.entries[0].amount).toBeNull();
  });
});
