/**
 * Who was on the other side of a transaction?
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this pins
 *
 * Every client titled a ledger row with the customer's own narration, so a transfer to a colleague
 * read "carry buy airtime" in the history. The fix is to title it "Transfer to Ada Obi" — and the
 * name was not in the row. `transactions` has no counterparty column at all, and for an internal
 * transfer the identity was never persisted: both legs were written with `note: note || "Transfer to
 * user"` and the names were only loaded AFTER the commit, to address an email.
 *
 * So the name is derived on read. The two derivations are the whole feature, and each has a way of
 * being subtly wrong that would name the WRONG person — which is worse than the bug being fixed:
 *
 *   1. Both legs of an internal transfer store the SAME from/to pair. The leg is distinguished by
 *      `type`, not by column order, so "the other wallet" cannot be read off one column. Get this
 *      backwards and a customer's own name appears as their recipient.
 *   2. External transfers link to `bank_transfers` by a STRING CONVENTION — `PP-XFER-<id>` — with no
 *      foreign key. Parse it loosely and a provider reference that merely starts with similar
 *      characters resolves to an unrelated recipient.
 *
 * The pure decision functions are tested directly here, with no database. `resolveCounterparties`
 * itself is a batching query and is covered by the route-level suite.
 */
import { describe, expect, it, vi } from "vitest";

/*
 * `counterparty.ts` imports `db` at module scope. A tripwire rather than a fake: everything asserted
 * below is a pure function that must not touch a database, and a permissive mock would hide the day
 * that stops being true.
 */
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
    /*
     * THE safety property. There is no foreign key here — the link is a string convention — so a
     * loose match would resolve a provider's own reference to one of our bank transfers and print a
     * stranger's name as the recipient of somebody else's money.
     */
    for (const bad of [
      "PP-XFER-4200-RETRY", // suffixed
      "XPP-XFER-4200", // prefixed
      "PP-XFER-", // no id
      "PP-XFER-abc",
      "PP-XFER-4200a",
      "PP_XFER_4200",
      "pp-xfer-4200", // case matters; the writer emits upper case
      "9PD000000000004242", // a 9PSB bill reference
      "PP-2026-0001", // a staff id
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

  /*
   * The shape both legs of an internal transfer actually have: identical from/to, distinguished only
   * by `type`. This is the fact the function exists to cope with.
   */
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
    /*
     * The real storage shape — the internal transfer route inserts both rows with
     * `fromWalletId: sender, toWalletId: recipient`, so the credit leg's `fromWalletId` is NOT the
     * counterparty's wallet from the recipient's point of view; `type` is the only thing that says
     * which side the reader is on.
     *
     * Reading `fromWalletId` for a credit would give the sender — correct here by luck. Reading
     * `toWalletId` would give the recipient, i.e. the customer themselves. This asserts the sender
     * is named from the RECIPIENT's perspective on a row shaped the way the database really writes it.
     */
    const creditLegAsStored = { id: 3, type: "transfer_in", fromWalletId: MINE, toWalletId: THEIRS };
    // Viewed by wallet THEIRS — the recipient. Their counterparty is the sender, wallet MINE.
    expect(counterpartyWalletId(creditLegAsStored, THEIRS)).toBe(MINE);
  });

  it("never names the viewer's own wallet", () => {
    /*
     * A self-transfer, and the degenerate rows a hand-edited or legacy row can produce. Returning
     * `myWalletId` here would title the row "Transfer to <the customer themselves>".
     */
    expect(counterpartyWalletId({ id: 4, type: "transfer_out", fromWalletId: MINE, toWalletId: MINE }, MINE)).toBeNull();
    expect(counterpartyWalletId({ id: 5, type: "transfer_in", fromWalletId: MINE, toWalletId: MINE }, MINE)).toBeNull();
  });

  it("falls back to 'the side that is not mine' when type is missing", () => {
    // Rows predating the `type`/`direction` columns must still resolve rather than going blank.
    expect(counterpartyWalletId({ id: 6, fromWalletId: MINE, toWalletId: THEIRS }, MINE)).toBe(THEIRS);
    expect(counterpartyWalletId({ id: 7, fromWalletId: THEIRS, toWalletId: MINE }, MINE)).toBe(THEIRS);
  });

  it("returns null for a row with only one side", () => {
    /*
     * A bill payment, a withdrawal, an inbound funding credit. These have no counterparty WALLET, and
     * inventing one would attach a name to a transaction that has none.
     */
    expect(counterpartyWalletId({ id: 8, type: "airtime", fromWalletId: MINE, toWalletId: null }, MINE)).toBeNull();
    expect(counterpartyWalletId({ id: 9, type: "funding", fromWalletId: null, toWalletId: MINE }, MINE)).toBeNull();
  });

  it("returns null when the row involves neither of my wallets", () => {
    // Should be unreachable — the ledger scope filters it — but naming a stranger would be worse.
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
    /*
     * A row titled with nothing at all is worse than one titled "Transfer sent" — it looks broken.
     * Null is what lets the client fall back to the type label.
     */
    expect(fullNameOf({ firstName: "", lastName: "" })).toBeNull();
    expect(fullNameOf({ firstName: "   ", lastName: null })).toBeNull();
    expect(fullNameOf(null)).toBeNull();
    expect(fullNameOf(undefined)).toBeNull();
  });

  it("trims, so a padded column does not produce a padded title", () => {
    expect(fullNameOf({ firstName: "  Ada ", lastName: " Obi  " })).toBe("Ada Obi");
  });
});
