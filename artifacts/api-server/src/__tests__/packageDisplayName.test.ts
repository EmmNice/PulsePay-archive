/**
 * Clean customer-facing package names.
 *
 * ## Two defects, one function
 *
 * 9PSB returns the price inside `itemName`: `"DStv Compact + Showmax – N20,750"`.
 *
 * 1. The mobile checkout sheet showed `planName` — the SLUG derived from that label — so a
 *    customer reviewing a ₦20,750 payment read `Product: DStv · dstv-compact-showmax-n20-750`
 *    and `Package: dstv-compact-showmax-n20-...`. A database key, on the last screen before a
 *    debit.
 * 2. Where the label WAS shown, the price appeared twice: "DStv Yanga - N6,000" with "₦6,000"
 *    printed underneath it, and again as "Package price" and "Total payable" on the sheet.
 *
 * ## The invariant these tests exist to hold
 *
 * The trailing figure is removed ONLY when it equals the package's actual amount. A regex that
 * stripped any trailing number would mangle a bouquet legitimately named with one — "StarTimes
 * Nova 1", "GOtv Max 2" — and that is a worse outcome than a slightly redundant name, because
 * it renames a product the customer is choosing between.
 */
import { describe, it, expect, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
vi.mock("../db.js", () => ({ db: {}, pool: {} }));

const { packageDisplayName, slugifyPlanName } = await import("../billerCatalogue.js");

describe("the reported names", () => {
  it.each([
    ["DStv Yanga - N6,000", 6000, "DStv Yanga"],
    ["DStv Compact + Showmax – N20,750", 20750, "DStv Compact + Showmax"],
    ["DStv Confam + Great Wall + Showmax – N19,300", 19300, "DStv Confam + Great Wall + Showmax"],
    ["DStv Confam + Padi + Showmax – N19,900", 19900, "DStv Confam + Padi + Showmax"],
  ])("%s → %s", (label, amount, expected) => {
    expect(packageDisplayName(label, amount)).toBe(expected);
  });

  it("keeps a `+` that joins two real products", () => {
    /*
     * Only the separator immediately before the stripped price is cleaned up. "Compact +
     * Showmax" is two bouquets bundled, and dropping the plus would misdescribe the product.
     */
    expect(packageDisplayName("DStv Compact + Showmax – N20,750", 20750)).toContain("+");
  });
});

describe("separators and currency spellings", () => {
  it.each([
    ["DStv Padi N2,500", 2500],
    ["DStv Padi ₦2,500", 2500],
    ["DStv Padi NGN2,500", 2500],
    ["DStv Padi - N2500", 2500],
    ["DStv Padi – 2,500", 2500],
    ["DStv Padi — N2,500", 2500],
    ["DStv Padi | N2,500", 2500],
    ["DStv Padi: N2,500", 2500],
    ["DStv Padi, N2,500", 2500],
    ["DStv Padi  N2,500  ", 2500],
  ])("strips %s", (label, amount) => {
    expect(packageDisplayName(label, amount)).toBe("DStv Padi");
  });

  it("handles a decimal price", () => {
    expect(packageDisplayName("Prepaid Top-up - N1,500.00", 1500)).toBe("Prepaid Top-up");
  });
});

describe("the number is removed only when it IS the price", () => {
  it("keeps a trailing number that does not match the amount", () => {
    /*
     * The load-bearing case. These are real bouquet names, and the digit is part of the
     * product, not its price.
     */
    expect(packageDisplayName("StarTimes Nova 1", 1900)).toBe("StarTimes Nova 1");
    expect(packageDisplayName("GOtv Max 2", 4850)).toBe("GOtv Max 2");
    expect(packageDisplayName("DStv Premium W", 44500)).toBe("DStv Premium W");
  });

  it("keeps a price that disagrees with the amount", () => {
    /*
     * A label naming ₦6,000 on a package the provider prices at ₦6,500 is a data problem, and
     * hiding the disagreement is the wrong response — the customer should see both figures and
     * the mismatch should be reportable, not silently tidied away.
     */
    expect(packageDisplayName("DStv Yanga - N6,000", 6500)).toBe("DStv Yanga - N6,000");
  });

  it("strips regardless of how the price is punctuated, as long as it parses to the amount", () => {
    expect(packageDisplayName("DStv Yanga - N6000", 6000)).toBe("DStv Yanga");
    expect(packageDisplayName("DStv Yanga - N6,000", 6000)).toBe("DStv Yanga");
  });
});

describe("nothing is ever mangled into uselessness", () => {
  it("returns a name consisting only of its price unchanged", () => {
    // Stripping would leave the empty string, so the label is kept.
    expect(packageDisplayName("N6,000", 6000)).toBe("N6,000");
    expect(packageDisplayName("6000", 6000)).toBe("6000");
  });

  it("passes through a name with no trailing figure", () => {
    expect(packageDisplayName("DStv Compact", 10500)).toBe("DStv Compact");
    expect(packageDisplayName("GOtv Smallie", 1900)).toBe("GOtv Smallie");
  });

  it("survives empty and whitespace input", () => {
    expect(packageDisplayName("", 100)).toBe("");
    expect(packageDisplayName("   ", 100)).toBe("");
  });

  it("survives a non-finite amount", () => {
    // An amount we cannot compare against means we cannot prove the trailing figure is a
    // price, so the label stands.
    expect(packageDisplayName("DStv Yanga - N6,000", NaN)).toBe("DStv Yanga - N6,000");
  });
});

describe("the slug is unaffected", () => {
  it("still derives from the verbatim label, not the display name", () => {
    /*
     * `planName` is the wire value, the key `resolveCataloguePrice` looks a package up by, and
     * a string already written into historic ledger rows. Deriving it from the tidied name
     * would silently stop matching every transaction already recorded.
     */
    const label = "DStv Compact + Showmax – N20,750";
    expect(slugifyPlanName(label)).toBe("dstv-compact-showmax-n20-750");
    expect(slugifyPlanName(label)).not.toBe(slugifyPlanName(packageDisplayName(label, 20750)));
  });
});
