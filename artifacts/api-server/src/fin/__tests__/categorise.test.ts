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
    expect(categorise({ type: "transfer_out" }).key).toBe("transfers");
    expect(categorise({ type: "bank_transfer" }).key).toBe("transfers");
  });

  it("humanises a type nobody has taught it, rather than leaking the raw value", () => {
    expect(humaniseType("some_new_thing")).toBe("Some new thing");
    expect(humaniseType(null)).toBe("Other");
  });

  it("keeps unknown types as separate categories", () => {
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
    const merchant = extractMerchant({
      type: "bank_transfer",
      note: "Bank transfer to ADAEZE OKONKWO (0123456789) — rent for August",
    });
    expect(merchant).toBe("ADAEZE OKONKWO");
    expect(merchant).not.toMatch(/\d/);
  });

  it("returns the name exactly as the note recorded it", () => {
    for (const spelling of ["MTN", "Mtn", "mtn"]) {
      expect(
        extractMerchant({ type: "airtime", note: `Airtime top-up (${spelling}) for 08012345678` }),
      ).toBe(spelling);
    }
  });

  it("keeps the year in a vault name", () => {
    expect(
      extractMerchant({ type: "vault_deposit", note: "Deposit to vault: Rent 2027" }),
    ).toBe("Rent 2027");
  });

  it("leaves a person's name exactly as recorded", () => {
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
    expect(extractMerchant({ type: "airtime", note: "topped up my line" })).toBeNull();
    expect(extractMerchant({ type: "electricity", note: "paid NEPA" })).toBeNull();
    expect(extractMerchant({ type: "cable", note: "renewed my TV" })).toBeNull();
  });

  it("does not apply one category's pattern to another category's note", () => {
    expect(
      extractMerchant({ type: "data", note: "Airtime top-up (MTN) for 08012345678" }),
    ).toBeNull();
  });

  it("returns nothing when the captured text was only digits", () => {
    expect(
      extractMerchant({
        type: "bank_transfer",
        note: "Bank transfer to 0123456789 (0123456789) — x",
      }),
    ).toBeNull();
  });

  it("omits unidentifiable spending from the merchant list instead of bucketing it", () => {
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
