/**
 * The server cleans a reversal's note and internal reference before it reaches a customer.
 *
 * A reversal row carries an operations note ("Refund (admin-approved) — …") and an internal
 * reconciliation reference ("XFER-REFUND-<id>"). Both were reported as showing on a receipt. The
 * mobile app sanitised them on render, but the WEB app renders the API response directly and the
 * server passed them through raw — so this pins the fix at the one serializer every customer
 * transaction read goes through, which also cleans every historical row (it runs on read).
 */
import { describe, expect, it, vi } from "vitest";

/*
 * A tripwire, matching counterparty.test.ts: a reversal row has no wallet counterparty and a
 * reference that is not `PP-XFER-*`, so `withCounterparties` resolves it WITHOUT touching the
 * database. If that ever changes, this throws rather than hiding a new query.
 */
vi.mock("../../db.js", () => ({
  get db(): never {
    throw new Error("a reversal row must be cleaned without a database read");
  },
  pool: {},
}));

const { sanitizeCustomerNote, isInternalReference } = await import("../customerFacing.js");
const { withCounterparties } = await import("../counterparty.js");

describe("sanitizeCustomerNote", () => {
  it("strips (admin-approved) and tidies the separator", () => {
    expect(
      sanitizeCustomerNote("Refund (admin-approved) — transfer to FATAI GANIU (1100011303) failed."),
    ).toBe("Refund — transfer to FATAI GANIU (1100011303) failed.");
  });

  it("keeps the recipient and account number", () => {
    const out = sanitizeCustomerNote("Refund (admin-approved) — transfer to FATAI GANIU (1100011303) failed.");
    expect(out).toContain("FATAI GANIU");
    expect(out).toContain("(1100011303)");
    expect(out).not.toMatch(/admin/i);
  });

  it("leaves the new neutral note untouched", () => {
    const clean = "Refund for your transfer to FATAI GANIU (1100011303), which could not be completed.";
    expect(sanitizeCustomerNote(clean)).toBe(clean);
  });

  it("handles null/empty", () => {
    expect(sanitizeCustomerNote(null)).toBe("");
    expect(sanitizeCustomerNote("  ")).toBe("");
  });
});

describe("isInternalReference", () => {
  it("flags PulsePay's own reconciliation keys", () => {
    expect(isInternalReference("XFER-REFUND-7")).toBe(true);
    expect(isInternalReference("REFUND-1234")).toBe(true);
    expect(isInternalReference("VAULT-AF-9-2026-09-01")).toBe(true);
  });
  it("does NOT flag a transfer's own reference or a provider one", () => {
    expect(isInternalReference("PP-XFER-6")).toBe(false);
    expect(isInternalReference("9PD000000000004242")).toBe(false);
    expect(isInternalReference(null)).toBe(false);
  });
});

describe("withCounterparties cleans a reversal row for the customer", () => {
  const reversal = {
    id: 146,
    type: "reversal",
    fromWalletId: null,
    toWalletId: 1,
    gatewayTransactionReference: "XFER-REFUND-7",
    note: "Refund (admin-approved) — transfer to FATAI GANIU (1100011303) failed.",
  };

  it("drops the internal reference and cleans the note", async () => {
    const [row] = await withCounterparties([reversal], 1);
    // The internal XFER-REFUND-7 is gone; the client falls back to the wallet reference.
    expect(row.gatewayTransactionReference).toBeNull();
    // The note no longer exposes internal wording.
    expect(row.note).toBe("Refund — transfer to FATAI GANIU (1100011303) failed.");
  });

  it("leaves a clean note and a non-internal reference untouched", async () => {
    const [row] = await withCounterparties(
      [
        {
          id: 200,
          type: "reversal",
          gatewayTransactionReference: null,
          note: "Refund for your transfer to ADA (0123456789), which could not be completed.",
        },
      ],
      1,
    );
    expect(row.note).toBe("Refund for your transfer to ADA (0123456789), which could not be completed.");
    expect(row.gatewayTransactionReference).toBeNull();
  });
});


describe("withCounterparties adds a readable title for bill rows", () => {
  /*
   * ── Why a NEW field and not an overwrite ────────────────────────────────────────
   *
   * `note` is the audit text. The cleaner is lossy by design — it deletes the identifier clause —
   * so writing it over `note` would destroy what the row actually recorded. `displayTitle` is
   * additive, so an existing client that has never heard of it renders exactly what it does today
   * and a new client reads `displayTitle ?? note`.
   *
   * Read-time, so every cable and electricity row already in the ledger is fixed with no
   * migration and nothing stored is rewritten.
   */
  const bill = (note: string, id = 300) => ({
    id,
    type: "bill",
    fromWalletId: 1,
    toWalletId: null,
    gatewayTransactionReference: "9PD000000000004242",
    note,
  });

  it("cleans the reported cable note without touching the note itself", async () => {
    const [row] = await withCounterparties(
      [bill("DSTV (dstv-padi-n4-400) for IUC: 2488624255")],
      1,
    );
    expect(row.displayTitle).toBe("DStv Padi");
    // The raw audit text survives, in full.
    expect(row.note).toBe("DSTV (dstv-padi-n4-400) for IUC: 2488624255");
    // And the provider reference is not disturbed.
    expect(row.gatewayTransactionReference).toBe("9PD000000000004242");
  });

  it("collapses a doubled brand prefix", async () => {
    const [row] = await withCounterparties([bill("DStv DStv Padi")], 1);
    expect(row.displayTitle).toBe("DStv Padi");
  });

  it("omits displayTitle when the note is already fit to read", async () => {
    /*
     * Omitted rather than duplicated, so the overwhelming majority of rows — transfers, which have
     * nothing to clean — do not carry the same string twice.
     */
    const [row] = await withCounterparties([bill("Transfer to Ada Obi")], 1);
    expect("displayTitle" in row).toBe(false);
    expect(row.note).toBe("Transfer to Ada Obi");
  });

  it("adds ONLY customerReference to a row with nothing else to change", async () => {
    /*
     * This used to assert `out` was the IDENTICAL object (`toBe(row)`), because the enrichment
     * had a fast path that returned the row untouched when no counterparty, reference
     * substitution, note edit or retitle applied.
     *
     * That fast path is deliberately gone: `customerReference` is emitted on every row, so a
     * client never has to reimplement the fallback chain over three reference columns and the
     * receipt can never disagree with the detail screen about which one to show.
     *
     * What the original assertion was really protecting is still worth protecting — that a
     * plain row does not silently acquire a pile of fields — so it is now asserted precisely:
     * exactly one key is added, and every original value is untouched.
     */
    const row = {
      id: 400,
      type: "transfer",
      fromWalletId: 1,
      toWalletId: null,
      gatewayTransactionReference: null,
      note: "Lunch money",
      createdAt: new Date("2026-09-18T06:04:00Z"),
    };
    const [out] = await withCounterparties([row], 1);

    expect(Object.keys(out).sort()).toEqual([...Object.keys(row), "customerReference"].sort());
    for (const [k, v] of Object.entries(row)) {
      expect(out[k as keyof typeof out]).toBe(v);
    }
    // Derived from the row's own id and date, because it has no provider reference.
    expect(out.customerReference).toBe("TXN-20260918-0400");
  });

  it("never emits an undefined-ish title for a row with no note", async () => {
    for (const note of [null, "", "   "] as any[]) {
      const [row] = await withCounterparties([bill(note)], 1);
      expect("displayTitle" in row).toBe(false);
    }
  });
});
