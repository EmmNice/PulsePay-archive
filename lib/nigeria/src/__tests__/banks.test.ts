/**
 * Bank display identity: the table behind the bank tiles in the transfer flow.
 *
 * Web and mobile share this one short-tag implementation, and every bg/fg pair must be legible.
 * Colours are approximations of each brand and NIP codes are optional, so neither is asserted.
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
    /* A code on two banks means one silently wins the lookup, depending on table order. */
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
     * `match` runs against a lowercased, alphanumeric-only string, so a pattern with a space or
     * capital never matches and the bank silently falls through to the derived tile.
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
    /* 3:1 is the WCAG AA threshold for large/bold text, which is what a tile tag is. */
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
    /* None of these fall out of a "first word" rule, which is why the table is explicit. */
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
    // Provider lists always contain banks we have not seen; they must still render a readable tag.
    expect(bankShortLabel("Fictional Microfinance Bank Limited")).toBe("FICTIONAL");
  });

  it("never returns blank for a non-blank name", () => {
    /* "Commercial Bank" has every word stripped as noise, which must not yield an empty tag. */
    expect(bankShortLabel("Commercial Bank")).not.toBe("");
    expect(bankShortLabel("Bank Plc Limited")).not.toBe("");
  });

  it("returns empty for empty input, so a caller can omit the tag entirely", () => {
    expect(bankShortLabel("")).toBe("");
    expect(bankShortLabel(null)).toBe("");
    expect(bankShortLabel(undefined)).toBe("");
  });

  it("respects maxLength on both the table and the derived path", () => {
    /* The cap applies to table entries as well as derived tags. */
    expect(bankShortLabel("Moniepoint MFB", 4)).toBe("MONI");
    expect(bankShortLabel("Sparkling Microfinance Bank", 4)).toBe("SPAR");
  });

  it("does not confuse Union Bank with Unity Bank", () => {
    // Two different banks whose normalised names share the prefix "uni".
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
     * The code index is hand-maintained; the name comes from the provider. On conflict the name
     * wins, so a stale code mapping cannot repaint a bank in another brand's colours.
     */
    const tile = bankTile({ code: "058", name: "Zenith Bank" });
    expect(tile.short).toBe("ZENITH");
  });

  it("always returns a tile, never null", () => {
    // Callers rely on this instead of each writing their own fallback.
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
    /* The label must match the name on the confirmation screen and receipt. */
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
    // The bank table describes external banks only.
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
