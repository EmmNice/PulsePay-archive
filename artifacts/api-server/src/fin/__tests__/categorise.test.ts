/**
 * Categorisation, and the merchant names parsed out of free text.
 *
 * ## The two failures worth testing for
 *
 * The first is what the customer saw: a spending breakdown that read
 * `utility_convenience_fee: ₦150.00`, because every "category" in this product was the raw
 * `transactions.type` printed as-is.
 *
 * The second is the one introduced by fixing the first. The network, the disco and the
 * recipient live only inside the free-text `note`, so extracting them means parsing strings
 * — and a parser that guesses produces a merchant name the customer cannot tell apart from
 * a real one. Most of the assertions below are therefore about NOT extracting: the notes
 * that must yield nothing matter more than the ones that must yield MTN.
 *
 * The literal note strings used here are copied from the template literals in
 * `routes/routes.ts`. That is the point of them: if somebody edits how a note is composed,
 * these fail, rather than the merchant silently becoming null in production.
 */

import { describe, it, expect } from "vitest";

import {
  categorise,
  humaniseType,
  extractMerchant,
  isCredit,
  isInternal,
  spendByCategory,
  spendByMerchant,
} from "../categorise.js";

describe("a category is something a customer would say out loud", () => {
  it("never returns a schema name for a known type", () => {
    /*
     * The reported defect, as an assertion. `utility_convenience_fee` was on a customer's
     * screen; an underscore is the tell that a database column reached the surface.
     */
    for (const type of [
      "airtime", "data", "electricity", "cable", "subscription",
      "transfer_out", "bank_transfer", "utility_convenience_fee",
      "card_maintenance_fee", "vault_deposit", "card_funding", "transfer_in",
    ]) {
      const label = categorise({ type }).label;
      expect(label, type).not.toMatch(/_/);
      expect(label[0], type).toBe(label[0]!.toUpperCase());
    }
  });

  it("gives fees one name instead of five", () => {
    const keys = [
      "card_maintenance_fee",
      "card_issuance_fee",
      "kyc_lookup_fee",
      "utility_convenience_fee",
      "vault_break_penalty",
    ].map((type) => categorise({ type }).key);
    expect(new Set(keys).size).toBe(1);
    expect(categorise({ type: "kyc_lookup_fee" }).label).toBe("Fees and charges");
  });

  it("merges an internal transfer and a bank transfer into one category", () => {
    /*
     * The distinction is real to the ledger — one is a double entry, the other leaves for
     * another bank — and meaningless to the customer, who sent money to somebody either
     * way. Split, it produced two small numbers where one meaningful one belongs.
     */
    expect(categorise({ type: "transfer_out" }).key).toBe("transfers");
    expect(categorise({ type: "bank_transfer" }).key).toBe("transfers");
  });

  it("humanises a type nobody has taught it, rather than leaking the raw value", () => {
    // A type added by a future feature has to read acceptably on the day it ships.
    expect(humaniseType("some_new_thing")).toBe("Some new thing");
    expect(humaniseType(null)).toBe("Other");
  });

  it("keeps unknown types as separate categories", () => {
    /*
     * Mapping everything unrecognised onto one `other` key was the first implementation and
     * was wrong: several unrelated things merged into a single row that then took the label
     * of whichever came first, so three totals appeared as one under one of their names.
     */
    const rows = spendByCategory([
      { amount: 100, type: "mystery_one", direction: "DEBIT" },
      { amount: 200, type: "mystery_two", direction: "DEBIT" },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.label)).toEqual(["Mystery two", "Mystery one"]);
  });
});

describe("which way the money went", () => {
  it("treats a CREDIT direction as income even for an unknown type", () => {
    // Guessing `out` for everything unrecognised silently inflates spending.
    expect(isCredit({ type: "something_new", direction: "CREDIT" })).toBe(true);
    expect(isCredit({ type: "something_new", direction: "DEBIT" })).toBe(false);
  });

  it("treats moving money between the customer's own pockets as neither", () => {
    for (const type of ["card_funding", "card_withdrawal", "vault_deposit", "vault_maturity"]) {
      expect(isInternal({ type }), type).toBe(true);
      expect(isCredit({ type }), type).toBe(false);
    }
  });

  it("excludes internal movements from a spending breakdown entirely", () => {
    const rows = spendByCategory([
      { amount: 5000, type: "card_funding", direction: "DEBIT" },
      { amount: 300, type: "airtime", direction: "DEBIT" },
    ]);
    expect(rows).toEqual([{ key: "airtime", label: "Airtime", total: 300, count: 1 }]);
  });
});

describe("who the money went to, parsed from the note the routes actually write", () => {
  it("reads the network off an airtime note", () => {
    expect(
      extractMerchant({ type: "airtime", note: "Airtime top-up (MTN) for 08012345678" }),
    ).toBe("MTN");
  });

  it("reads the network off a data note, without the plan size", () => {
    // `Data bundle (GLO 1.5GB · 30 days) for ...` — the merchant is GLO, not "GLO 1.5GB".
    expect(
      extractMerchant({
        type: "data",
        note: "Data bundle (GLO 1.5GB · 30 days) for 08012345678",
      }),
    ).toBe("GLO");
  });

  it("reads the disco off an electricity note, token and all", () => {
    expect(
      extractMerchant({
        type: "electricity",
        note: "Electricity Bill (IKEDC) for Meter: 04123456789. Token: 1234-5678-9012",
      }),
    ).toBe("IKEDC");
  });

  it("reads the provider off a cable note, which has no leading label", () => {
    /*
     * Cable is the awkward one: `DSTV (Compact) for IUC: 7012345678` puts the provider
     * first with nothing in front of it, so the pattern is anchored on the trailing
     * ` for IUC:` instead. Without that anchor it would match the start of almost any note.
     */
    expect(
      extractMerchant({ type: "cable", note: "DSTV (Compact) for IUC: 7012345678" }),
    ).toBe("DSTV");
  });

  it("reads the subscription name", () => {
    expect(
      extractMerchant({ type: "subscription", note: "Paid Netflix subscription" }),
    ).toBe("Netflix");
  });

  it("reads the recipient off a bank transfer and leaves out the account number", () => {
    /*
     * The privacy case. This note contains a real account number, and this module must not
     * become the path by which one reaches a model.
     */
    const merchant = extractMerchant({
      type: "bank_transfer",
      note: "Bank transfer to ADAEZE OKONKWO (0123456789) — rent for August",
    });
    expect(merchant).toBe("ADAEZE OKONKWO");
    expect(merchant).not.toMatch(/\d/);
  });

  it("returns the name exactly as the note recorded it", () => {
    /*
     * An earlier version upper-cased anything short enough to look like a network code, so
     * that `MTN`, `Mtn` and `mtn` would display identically. It also turned a vault called
     * "Rent 2027" into "RENT", which is how the heuristic got caught. The folding is
     * unnecessary: `spendByMerchant` keys on the lower-cased name, so the spellings total
     * together anyway — see "adds up repeat payments to one payee" below.
     */
    for (const spelling of ["MTN", "Mtn", "mtn"]) {
      expect(
        extractMerchant({ type: "airtime", note: `Airtime top-up (${spelling}) for 08012345678` }),
      ).toBe(spelling);
    }
  });

  it("keeps the year in a vault name", () => {
    /*
     * `Rent 2027` came back as `Rent`, because the counterparty sanitiser strips digit runs
     * of four or more to remove account numbers. A vault name is the customer's own label on
     * their own pot, not a third party's record, and stripping the year merged "Rent 2026"
     * and "Rent 2027" into one thing.
     */
    expect(
      extractMerchant({ type: "vault_deposit", note: "Deposit to vault: Rent 2027" }),
    ).toBe("Rent 2027");
  });

  it("leaves a person's name exactly as recorded", () => {
    // Re-casing somebody's name is not this module's business; that spelling is what
    // appears on the customer's own receipt.
    expect(
      extractMerchant({
        type: "bank_transfer",
        note: "Bank transfer to Adaeze Okonkwo (0123456789) — rent",
      }),
    ).toBe("Adaeze Okonkwo");
  });
});

describe("it does not guess", () => {
  it("returns nothing for an empty note", () => {
    expect(extractMerchant({ type: "airtime", note: null })).toBeNull();
    expect(extractMerchant({ type: "airtime", note: "   " })).toBeNull();
  });

  it("returns nothing when the note does not match the format", () => {
    /*
     * The whole rule of this module: parse, never guess. A merchant Fin invented is worse
     * than one Fin does not know, because the customer cannot tell the difference.
     */
    expect(extractMerchant({ type: "airtime", note: "topped up my line" })).toBeNull();
    expect(extractMerchant({ type: "electricity", note: "paid NEPA" })).toBeNull();
    expect(extractMerchant({ type: "cable", note: "renewed my TV" })).toBeNull();
  });

  it("does not apply one category's pattern to another category's note", () => {
    // An airtime note passed with type `data` must not yield MTN — the patterns are keyed
    // on the category precisely so a format collision cannot cross-contaminate.
    expect(
      extractMerchant({ type: "data", note: "Airtime top-up (MTN) for 08012345678" }),
    ).toBeNull();
  });

  it("returns nothing when the captured text was only digits", () => {
    // `sanitiseCounterparty` strips digit runs; what is left must not be passed off as a
    // name. An account number is not a merchant.
    expect(
      extractMerchant({
        type: "bank_transfer",
        note: "Bank transfer to 0123456789 (0123456789) — x",
      }),
    ).toBeNull();
  });

  it("omits unidentifiable spending from the merchant list instead of bucketing it", () => {
    /*
     * An "Unknown: ₦180,000.00" row at the top of the list looks like an answer and tells
     * the customer nothing. A shorter, honest list is better.
     */
    const rows = spendByMerchant([
      { amount: 180_000, type: "transfer_out", direction: "DEBIT", note: null },
      { amount: 500, type: "airtime", direction: "DEBIT", note: "Airtime top-up (MTN) for 080" },
    ]);
    expect(rows).toEqual([{ key: "mtn", label: "MTN", total: 500, count: 1 }]);
    expect(JSON.stringify(rows).toLowerCase()).not.toContain("unknown");
  });
});

describe("merchant totals", () => {
  it("prefers a resolved counterparty over anything parsed from text", () => {
    // The counterparty comes from `bank_transfers` or the other wallet's owner — a record,
    // not a string parsed out of free text.
    const rows = spendByMerchant([
      {
        amount: 1000,
        type: "bank_transfer",
        direction: "DEBIT",
        note: "Bank transfer to WRONG NAME (0123456789) — x",
        counterparty: "ADAEZE OKONKWO · GTBank",
      },
    ]);
    expect(rows[0]!.label).toBe("ADAEZE OKONKWO · GTBank");
  });

  it("adds up repeat payments to one payee and sorts by size", () => {
    const rows = spendByMerchant([
      { amount: 500, type: "airtime", direction: "DEBIT", note: "Airtime top-up (MTN) for 080" },
      { amount: 1500, type: "airtime", direction: "DEBIT", note: "Airtime top-up (mtn) for 080" },
      { amount: 900, type: "cable", direction: "DEBIT", note: "DSTV (Compact) for IUC: 70" },
    ]);
    expect(rows.map((r) => [r.label, r.total, r.count])).toEqual([
      ["MTN", 2000, 2],
      ["DSTV", 900, 1],
    ]);
  });

  it("counts no income towards spending, whatever it was with", () => {
    const rows = spendByMerchant([
      { amount: 90_000, type: "transfer_in", direction: "CREDIT", counterparty: "FATAI GANIU" },
    ]);
    expect(rows).toEqual([]);
  });
});
