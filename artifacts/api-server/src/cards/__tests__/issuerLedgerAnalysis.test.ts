import { describe, expect, it } from "vitest";

import { analyseLedgerForWithdrawal } from "../issuerLedgerMatch";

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
    expect(a.entries.find((e) => e.id === "txn-9")!.verdict).toBe("match");
    expect(a.entries.find((e) => e.id === "txn-9")!.reasons).toEqual([]);
    expect(a.entries.find((e) => e.id === "txn-1")!.verdict).toBe("rejected");
    expect(a.entries.find((e) => e.id === "txn-1")!.reasons[0]).toMatch(/authorised as issuer transaction txn-9/);
  });

  it("does NOT fall back to category matching when a recorded id is absent from the ledger", () => {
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
    const a = analyseLedgerForWithdrawal(row(), [entry({ id: "a" }), entry({ id: "b" })]);
    expect(a.match).toBeUndefined();
    expect(a.ambiguous).toBe(true);
    expect(a.candidates.length).toBe(2);
    expect(a.entries.every((e) => e.verdict === "candidate")).toBe(true);
  });

  it("reports every reason an entry failed, not just the first", () => {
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
    const a = analyseLedgerForWithdrawal(row(), [entry({ amount: undefined })]);
    expect(a.entries[0].amount).toBeNull();
  });
});
