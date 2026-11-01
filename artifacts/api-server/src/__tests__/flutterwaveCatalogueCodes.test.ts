// Flutterwave takes its vend code from the bill catalogue, falling back to a control key.
//
// Operators map products to provider vend codes in `bill_catalogue_provider_mappings` through the
// admin catalogue screen. The `bills_product_map_flw` control key remains the fallback because
// airtime and data sit outside the catalogue (`BillCategoryKey` covers cable and electricity only).
// These tests drive `chooseBillerItem` directly, since it is pure and holds the whole decision.

import { describe, it, expect } from "vitest";

// Set before the module graph loads: `flutterwave-bills` imports `db`, which refuses to build a pool
// without a connection string. Nothing here touches the database. Static imports hoist above this,
// hence the dynamic import.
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
    // A mapping stores provider_biller_id and provider_product_code separately and only the product code
    // reaches an adapter. The biller is stable per biller (DStv is always BIL099), so borrow it.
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
    // Guessing a biller code would vend the wrong product. `unconfigured` lets the chain try another
    // provider with nothing vended.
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
    // A malformed mapping must surface. Falling back to the control-key product would deliver a
    // different package from the one mapped.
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
    // Airtime is outside the catalogue and works with zero configuration, so these defaults must stay
    // parseable by the same rule.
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
