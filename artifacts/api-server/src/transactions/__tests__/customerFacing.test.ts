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
