// Flutterwave resolves its vend code from the bill catalogue, not only from a control key.
//
// ## What this is defending
//
// `bill_catalogue_provider_mappings` is where an operator maps a product to a provider's own vend code,
// through the admin catalogue screen. `resolveVend` reads it, `dispatchBill` narrows it to the provider
// being attempted, and 9PSB honours it — `resolveBillsItemId` gives `opts.itemId` precedence over its
// own control key.
//
// The Flutterwave adapter ignored it completely and read only the `bills_product_map_flw` control key.
// So an operator could map a cable bouquet to Flutterwave, see it saved, and the vend would still report
// `unconfigured` — because the table the admin UI wrote to was not the table delivery read. Two sources
// of truth for one fact. That is why cable had no Flutterwave failover, and why the admin screen's "No
// Flutterwave backup" warning was accurate for the wrong reason.
//
// The control key stays as the fallback deliberately: airtime and data sit outside the catalogue
// (`BillCategoryKey` covers cable and electricity only) and are configured nowhere else, so removing it
// would break the one bill kind that has always worked with zero setup.
//
// These tests drive `chooseBillerItem` directly. It is the whole decision and it is pure, so there is no
// database to mock and no downstream call that could make a test pass for the wrong reason.

import { describe, it, expect } from "vitest";

// Set before the module graph loads: `flutterwave-bills` imports `db`, which refuses to construct a
// pool without a connection string. Nothing here touches the database — the function under test is
// pure — so a placeholder is honest. Static imports hoist above this, hence the dynamic import.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { chooseBillerItem, isBillerItem, DEFAULT_AIRTIME_CODES } = await import("../flutterwave-bills.js");

const CONTROL_KEY_ENTRY = "BIL099:CB000";

describe("the catalogue code takes precedence over the control key", () => {
  it("uses a complete catalogue pair even when the control key knows nothing", () => {
    const got = chooseBillerItem(undefined, "BIL099:CB101");
    expect(isBillerItem(got) && got).toEqual({ billerCode: "BIL099", itemCode: "CB101" });
  });

  it("prefers the catalogue when both are configured and they disagree", () => {
    // The catalogue is the surface an operator actually edits, so it must win.
    const got = chooseBillerItem("BIL900:OLD999", "BIL099:CB101");
    expect(isBillerItem(got) && got).toEqual({ billerCode: "BIL099", itemCode: "CB101" });
  });

  it("combines a bare catalogue item code with the biller the control key already holds", () => {
    // The case that matters most: a mapping stores provider_biller_id and provider_product_code in
    // separate columns and only the product code reaches an adapter. The biller is stable per biller —
    // DStv is always BIL099 — so borrow it rather than making an operator restate it per bouquet.
    const got = chooseBillerItem(CONTROL_KEY_ENTRY, "CB101");
    expect(isBillerItem(got) && got).toEqual({ billerCode: "BIL099", itemCode: "CB101" });
  });

  it("tolerates whitespace around a catalogue code", () => {
    const got = chooseBillerItem(CONTROL_KEY_ENTRY, "  BIL099 : CB101 ");
    expect(isBillerItem(got) && got).toEqual({ billerCode: "BIL099", itemCode: "CB101" });
  });
});

describe("it refuses rather than guesses", () => {
  it("refuses a bare item code when no biller is known anywhere", () => {
    // Guessing a biller code would send a real vend to the wrong product. `unconfigured` is the safe
    // answer: the chain can still try another provider, and nothing has been vended.
    const got = chooseBillerItem(undefined, "CB101");
    expect(isBillerItem(got)).toBe(false);
    expect(got).toEqual({ reason: "CATALOGUE_ITEM_WITHOUT_BILLER", value: "CB101" });
  });

  it("refuses a half-written catalogue pair instead of vending on the half it has", () => {
    expect(chooseBillerItem(CONTROL_KEY_ENTRY, "BIL099:")).toEqual({
      reason: "MALFORMED_CATALOGUE",
      value: "BIL099:",
    });
    expect(chooseBillerItem(CONTROL_KEY_ENTRY, ":CB101")).toEqual({
      reason: "MALFORMED_CATALOGUE",
      value: ":CB101",
    });
  });

  it("does not silently fall back to the control key when the catalogue code is malformed", () => {
    // A malformed mapping is an operator mistake that must surface. Quietly vending the control-key
    // product instead would deliver a DIFFERENT package than the one that was mapped.
    const got = chooseBillerItem(CONTROL_KEY_ENTRY, "BIL099:");
    expect(isBillerItem(got)).toBe(false);
  });

  it("distinguishes nothing-configured from badly-configured", () => {
    // Different operator actions are required, so they must not collapse into one message.
    expect(chooseBillerItem(undefined)).toEqual({ reason: "NONE_CONFIGURED" });
    expect(chooseBillerItem("")).toEqual({ reason: "NONE_CONFIGURED" });
    expect(chooseBillerItem("   ")).toEqual({ reason: "NONE_CONFIGURED" });
    expect(chooseBillerItem("BIL099")).toEqual({ reason: "MALFORMED_CONFIGURED", value: "BIL099" });
  });
});

describe("the control key still works where the catalogue does not reach", () => {
  it("resolves from the control key when the catalogue supplies no code", () => {
    const got = chooseBillerItem("BIL119:EL119");
    expect(isBillerItem(got) && got).toEqual({ billerCode: "BIL119", itemCode: "EL119" });
  });

  it("treats an empty catalogue code as absent rather than as a refusal", () => {
    // `dispatchBill` passes `opts.itemId` through unchanged, which is undefined for airtime and data.
    for (const absent of [undefined, null, ""]) {
      const got = chooseBillerItem("BIL119:EL119", absent as any);
      expect(isBillerItem(got) && got, String(absent)).toEqual({ billerCode: "BIL119", itemCode: "EL119" });
    }
  });

  it("keeps the built-in airtime codes usable as a complete pair", () => {
    // Airtime is outside the catalogue and has always worked with zero configuration. It must keep
    // doing so, which means these defaults have to remain parseable by the same rule.
    for (const [network, raw] of Object.entries(DEFAULT_AIRTIME_CODES)) {
      const got = chooseBillerItem(raw);
      expect(isBillerItem(got), network).toBe(true);
      if (isBillerItem(got)) {
        expect(got.billerCode, network).toMatch(/^BIL\d+$/);
        expect(got.itemCode, network).toMatch(/^AT\d+$/);
      }
    }
  });
});
