/**
 * Bank display identity — the table behind the tiles in the transfer flow.
 *
 * ## What is being protected
 *
 * Two things, and the second is the one that would actually reach a customer.
 *
 * **Consistency.** The short tag was derived twice and differently. Mobile had a tested regex
 * table producing "GTB"; web did an inline `.replace(" Bank","")` chain producing "Guaranty
 * Trust". One bank, two labels, in the same flow. There is now one implementation and these
 * tests are what stop a second one being reintroduced by accident.
 *
 * **Legibility.** A tile is a coloured square with text on it. If a `bg`/`fg` pair does not
 * contrast, the bank's name is invisible and the tile is worse than the plain text it replaced.
 * That is checkable, so it is checked here for every row rather than eyeballed once.
 *
 * ## What is deliberately NOT asserted
 *
 * That the colours are each bank's official brand colour. They are recognisable
 * approximations, `banks.ts` says so, and a test claiming otherwise would be asserting
 * something nobody here can verify. The NIP codes are treated the same way: `codes` is an
 * accelerator, not the identity of a row, so no test requires a row to have one.
 */
import { describe, expect, it } from "vitest";
import {
  BANK_BRANDS,
  PULSEPAY_BANK_BRAND,
  UNKNOWN_BANK_COLOURS,
  bankBrandByCode,
  bankBrandByName,
  bankShortLabel,
  bankTile,
  normaliseBankName,
} from "../banks";

/** Relative luminance per WCAG 2.1. */
function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const channel = (i: number) => {
    const v = parseInt(h.slice(i * 2, i * 2 + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const ALL = [...BANK_BRANDS, PULSEPAY_BANK_BRAND];

describe("the table is well formed", () => {
  it("has no duplicate ids", () => {
    const ids = ALL.map((b) => b.id);
    expect(new Set(ids).size, `duplicate id in ${ids.join(", ")}`).toBe(ids.length);
  });

  it("has no duplicate NIP codes across rows", () => {
    /*
     * A code appearing on two banks means one of them silently wins the lookup, and which one
     * depends on table order — the worst kind of bug to find in a money flow, even a display-only
     * one, because it is invisible until somebody recognises the wrong brand.
     */
    const codes = ALL.flatMap((b) => b.codes ?? []);
    expect(new Set(codes).size, `duplicate NIP code in ${codes.join(", ")}`).toBe(codes.length);
  });

  it("uses six-digit hex for every colour, so contrast can be computed", () => {
    for (const brand of [...ALL, { id: "unknown", ...UNKNOWN_BANK_COLOURS }]) {
      expect(brand.bg, `${brand.id} bg`).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(brand.fg, `${brand.id} fg`).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });

  it("writes every matcher in normalised form", () => {
    /*
     * `match` is tested against a lowercased, alphanumeric-only string. A pattern containing a
     * space or a capital can never match anything, and it fails SILENTLY — the bank just falls
     * through to the derived tile, which looks like a missing row rather than a broken regex.
     */
    for (const brand of ALL) {
      expect(brand.match.source, `${brand.id} matcher must be lowercase alphanumeric`).not.toMatch(
        /[A-Z ]/,
      );
    }
  });

  it("gives every row a tag that fits a tile", () => {
    for (const brand of ALL) {
      expect(brand.short.length, `${brand.id} tag too long`).toBeLessThanOrEqual(10);
      expect(brand.short, `${brand.id} tag`).toMatch(/^[A-Z0-9]+$/);
    }
  });
});

describe("every tile is legible", () => {
  it("clears WCAG AA for large text on every brand colour", () => {
    /*
     * 3:1 is the AA threshold for large/bold text, which is what a tag on a tile is. Below it the
     * bank's name is unreadable and the tile actively hides information the plain text showed.
     */
    for (const brand of [...ALL, { id: "unknown", ...UNKNOWN_BANK_COLOURS }]) {
      const ratio = contrast(brand.bg, brand.fg);
      expect(ratio, `${brand.id}: ${brand.fg} on ${brand.bg} is only ${ratio.toFixed(2)}:1`)
        .toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps the neutral tile visibly neutral, not a brand colour", () => {
    // A coloured "unknown" tile would imply an identity we do not have.
    const { bg } = UNKNOWN_BANK_COLOURS;
    const [r, g, b] = [1, 2, 3].map((i) => parseInt(bg.slice(i * 2 - 1, i * 2 + 1), 16));
    const spread = Math.max(r, g, b) - Math.min(r, g, b);
    expect(spread, `${bg} is too saturated for an unknown bank`).toBeLessThan(40);
  });
});

describe("the short tag", () => {
  it("uses the initialism people actually say", () => {
    /*
     * The whole reason for an explicit table. None of these fall out of a "first word" rule, and
     * a customer scanning a list is looking for the initialism, not the legal name.
     */
    expect(bankShortLabel("Guaranty Trust Bank")).toBe("GTB");
    expect(bankShortLabel("United Bank for Africa")).toBe("UBA");
    expect(bankShortLabel("First City Monument Bank")).toBe("FCMB");
  });

  it("lands on the same entry whatever form the provider sends", () => {
    for (const variant of ["GTBank Plc", "Guaranty Trust Bank", "gtbank", "G T Bank"]) {
      expect(bankShortLabel(variant), variant).toBe("GTB");
    }
  });

  it("derives a tag for a bank not in the table", () => {
    // Not a failure case. A provider list we do not control will always contain rows we have not
    // seen, and they must still render something a person can read.
    expect(bankShortLabel("Fictional Microfinance Bank Limited")).toBe("FICTIONAL");
  });

  it("never returns blank for a non-blank name", () => {
    /*
     * A bank literally called "Commercial Bank" has every word stripped as noise. Falling through
     * to a blank tag would draw an empty coloured square next to an account number.
     */
    expect(bankShortLabel("Commercial Bank")).not.toBe("");
    expect(bankShortLabel("Bank Plc Limited")).not.toBe("");
  });

  it("returns empty for empty input, so a caller can omit the tag entirely", () => {
    expect(bankShortLabel("")).toBe("");
    expect(bankShortLabel(null)).toBe("");
    expect(bankShortLabel(undefined)).toBe("");
  });

  it("respects maxLength on both the table and the derived path", () => {
    /*
     * The regression this pins: the cap was applied only when deriving, so the parameter was
     * silently conditional on whether a bank happened to be in the table.
     */
    expect(bankShortLabel("Moniepoint MFB", 4)).toBe("MONI");
    expect(bankShortLabel("Sparkling Microfinance Bank", 4)).toBe("SPAR");
  });

  it("does not confuse Union Bank with Unity Bank", () => {
    // `^union` would claim "Unity" if it were not anchored away from it — two real, different
    // banks whose normalised names share a four-letter prefix.
    expect(bankShortLabel("Union Bank of Nigeria")).toBe("UNION");
    expect(bankShortLabel("Unity Bank Plc")).toBe("UNITY");
  });
});

describe("resolving a tile from whatever the call site has", () => {
  it("resolves from a name alone — the receipt case", () => {
    const tile = bankTile({ name: "Zenith Bank" });
    expect(tile.known).toBe(true);
    expect(tile.short).toBe("ZENITH");
  });

  it("resolves from a NIP code alone", () => {
    const tile = bankTile({ code: "058" });
    expect(tile.known).toBe(true);
    expect(tile.short).toBe("GTB");
  });

  it("prefers the name when the code disagrees with it", () => {
    /*
     * The code index is a hand-maintained note about a provider list we cannot verify. The name is
     * what the provider sent for THIS bank. If they conflict, trust the provider over our note —
     * otherwise a stale code mapping repaints a correctly-named bank in another brand's colour.
     */
    const tile = bankTile({ code: "058", name: "Zenith Bank" });
    expect(tile.short).toBe("ZENITH");
  });

  it("always returns a tile, never null", () => {
    // Every call site would otherwise have to invent the same fallback, and one of them would
    // get it wrong or skip it.
    for (const input of [{}, { name: "" }, { code: "" }, { name: "Totally Unknown Bank" }]) {
      const tile = bankTile(input);
      expect(tile.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(tile.fg).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });

  it("marks an unresolved bank as not known, and paints it neutral", () => {
    const tile = bankTile({ name: "Totally Unknown Bank" });
    expect(tile.known).toBe(false);
    expect(tile.bg).toBe(UNKNOWN_BANK_COLOURS.bg);
    expect(tile.short).toBe("TOTALLY");
  });

  it("keeps the provider's own name as the label, not ours", () => {
    /*
     * The tile's tag is ours; the label is the bank's. Substituting our `label` would show a
     * customer a name different from the one on the confirmation screen and the receipt.
     */
    expect(bankTile({ name: "GTBank Plc" }).label).toBe("GTBank Plc");
    expect(bankTile({ code: "058" }).label).toBe("Guaranty Trust Bank");
  });

  it("handles an internal PulsePay transfer without reaching into the bank table", () => {
    for (const input of [{ name: "PulsePay Wallet" }, { code: "internal" }, { code: "internal", name: "PulsePay" }]) {
      const tile = bankTile(input);
      expect(tile.known).toBe(true);
      expect(tile.short).toBe("PULSEPAY");
      expect(tile.bg).toBe(PULSEPAY_BANK_BRAND.bg);
    }
  });

  it("does not let PulsePay be found by a bank-table lookup", () => {
    // It is not a destination in the bank list, and a beneficiary named "PulsePay" must not pull
    // a row out of a table that describes external banks.
    expect(bankBrandByName("PulsePay Wallet")).toBeUndefined();
    expect(BANK_BRANDS.some((b) => b.id === "pulsepay")).toBe(false);
  });

  it("passes maxLength through to the tile tag", () => {
    expect(bankTile({ name: "Moniepoint MFB" }, 4).short).toBe("MONI");
    expect(bankTile({ name: "Unknown Cooperative Bank" }, 5).short).toBe("UNKNO");
  });
});

describe("normalisation", () => {
  it("strips everything a provider might vary", () => {
    expect(normaliseBankName("G.T. Bank (Plc) - 058")).toBe("gtbankplc058");
    expect(normaliseBankName(null)).toBe("");
  });
});

describe("code and name lookups", () => {
  it("returns undefined rather than guessing for an unknown code", () => {
    expect(bankBrandByCode("999999")).toBeUndefined();
    expect(bankBrandByCode(null)).toBeUndefined();
  });

  it("finds a brand by any name variant", () => {
    expect(bankBrandByName("Access Bank Plc")?.id).toBe("access");
    expect(bankBrandByName("")).toBeUndefined();
  });

  it("every declared code resolves back to its own row", () => {
    for (const brand of ALL) {
      for (const code of brand.codes ?? []) {
        expect(bankBrandByCode(code)?.id, `code ${code}`).toBe(brand.id);
      }
    }
  });
});
