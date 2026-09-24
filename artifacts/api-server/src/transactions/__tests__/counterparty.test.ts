import { describe, expect, it, vi } from "vitest";

vi.mock("../../db.js", () => ({
  get db(): never {
    throw new Error("these are pure functions — they must not read the database");
  },
  pool: {},
}));

const { bankTransferIdFrom, counterpartyWalletId, fullNameOf } = await import("../counterparty.js");

describe("linking a ledger row to its bank transfer", () => {
  it("reads the id out of the reference the transfer path writes", () => {
    expect(bankTransferIdFrom("PP-XFER-4200")).toBe(4200);
    expect(bankTransferIdFrom("  PP-XFER-7  ")).toBe(7);
  });

  it("refuses anything that is not exactly that shape", () => {
    for (const bad of [
      "PP-XFER-4200-RETRY",
      "XPP-XFER-4200",
      "PP-XFER-",
      "PP-XFER-abc",
      "PP-XFER-4200a",
      "PP_XFER_4200",
      "pp-xfer-4200",
      "9PD000000000004242",
      "PP-2026-0001",
      "",
    ]) {
      expect(bankTransferIdFrom(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("refuses a zero or absent id rather than querying for it", () => {
    expect(bankTransferIdFrom("PP-XFER-0")).toBeNull();
    expect(bankTransferIdFrom(null)).toBeNull();
    expect(bankTransferIdFrom(undefined)).toBeNull();
  });
});

describe("finding the wallet on the other side", () => {
  const MINE = 10;
  const THEIRS = 20;

  const legs = {
    out: { id: 1, type: "transfer_out", fromWalletId: MINE, toWalletId: THEIRS },
    in: { id: 2, type: "transfer_in", fromWalletId: THEIRS, toWalletId: MINE },
  };

  it("names the recipient on the debit leg", () => {
    expect(counterpartyWalletId(legs.out, MINE)).toBe(THEIRS);
  });

  it("names the sender on the credit leg", () => {
    expect(counterpartyWalletId(legs.in, MINE)).toBe(THEIRS);
  });

  it("is correct when BOTH legs carry the same from/to pair", () => {
    const creditLegAsStored = { id: 3, type: "transfer_in", fromWalletId: MINE, toWalletId: THEIRS };
    expect(counterpartyWalletId(creditLegAsStored, THEIRS)).toBe(MINE);
  });

  it("never names the viewer's own wallet", () => {
    expect(counterpartyWalletId({ id: 4, type: "transfer_out", fromWalletId: MINE, toWalletId: MINE }, MINE)).toBeNull();
    expect(counterpartyWalletId({ id: 5, type: "transfer_in", fromWalletId: MINE, toWalletId: MINE }, MINE)).toBeNull();
  });

  it("falls back to 'the side that is not mine' when type is missing", () => {
    expect(counterpartyWalletId({ id: 6, fromWalletId: MINE, toWalletId: THEIRS }, MINE)).toBe(THEIRS);
    expect(counterpartyWalletId({ id: 7, fromWalletId: THEIRS, toWalletId: MINE }, MINE)).toBe(THEIRS);
  });

  it("returns null for a row with only one side", () => {
    expect(counterpartyWalletId({ id: 8, type: "airtime", fromWalletId: MINE, toWalletId: null }, MINE)).toBeNull();
    expect(counterpartyWalletId({ id: 9, type: "funding", fromWalletId: null, toWalletId: MINE }, MINE)).toBeNull();
  });

  it("returns null when the row involves neither of my wallets", () => {
    expect(counterpartyWalletId({ id: 10, fromWalletId: 77, toWalletId: 88 }, MINE)).toBeNull();
  });
});

describe("building a printable name", () => {
  it("joins first and last", () => {
    expect(fullNameOf({ firstName: "Ada", lastName: "Obi" })).toBe("Ada Obi");
  });

  it("copes with only one part", () => {
    expect(fullNameOf({ firstName: "Ada", lastName: null })).toBe("Ada");
    expect(fullNameOf({ firstName: null, lastName: "Obi" })).toBe("Obi");
  });

  it("returns null rather than an empty or whitespace name", () => {
    expect(fullNameOf({ firstName: "", lastName: "" })).toBeNull();
    expect(fullNameOf({ firstName: "   ", lastName: null })).toBeNull();
    expect(fullNameOf(null)).toBeNull();
    expect(fullNameOf(undefined)).toBeNull();
  });

  it("trims, so a padded column does not produce a padded title", () => {
    expect(fullNameOf({ firstName: "  Ada ", lastName: " Obi  " })).toBe("Ada Obi");
  });
});
