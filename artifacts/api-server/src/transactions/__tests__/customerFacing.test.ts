import { describe, expect, it, vi } from "vitest";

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
    expect(row.gatewayTransactionReference).toBeNull();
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
    expect(row.note).toBe("DSTV (dstv-padi-n4-400) for IUC: 2488624255");
    expect(row.gatewayTransactionReference).toBe("9PD000000000004242");
  });

  it("collapses a doubled brand prefix", async () => {
    const [row] = await withCounterparties([bill("DStv DStv Padi")], 1);
    expect(row.displayTitle).toBe("DStv Padi");
  });

  it("omits displayTitle when the note is already fit to read", async () => {
    const [row] = await withCounterparties([bill("Transfer to Ada Obi")], 1);
    expect("displayTitle" in row).toBe(false);
    expect(row.note).toBe("Transfer to Ada Obi");
  });

  it("adds ONLY customerReference to a row with nothing else to change", async () => {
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
    expect(out.customerReference).toBe("TXN-20260918-0400");
  });

  it("never emits an undefined-ish title for a row with no note", async () => {
    for (const note of [null, "", "   "] as any[]) {
      const [row] = await withCounterparties([bill(note)], 1);
      expect("displayTitle" in row).toBe(false);
    }
  });
});
