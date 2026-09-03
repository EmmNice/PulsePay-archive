/**
 * The descriptor parser.
 *
 * The descriptors below are the real shapes card networks produce — channel
 * prefixes, aggregator stars, packed authorisation references, trailing country
 * and city tags. The parser's job is to find the merchant in there or to admit it
 * cannot, and the tests are split along exactly that line, because "returns null"
 * is a required behaviour here rather than a gap.
 */
import { describe, it, expect } from "vitest";
import {
  parseMerchantDescriptor,
  descriptorFor,
  normaliseMerchantKey,
  isReferenceToken,
} from "../merchantDescriptor";

describe("parseMerchantDescriptor — real descriptor shapes", () => {
  it("strips a leading channel prefix and a trailing country", () => {
    const p = parseMerchantDescriptor("POS-NETFLIX-US");
    expect(p.label).toBe("Netflix");
    expect(p.key).toBe("netflix");
  });

  it("strips a packed authorisation reference", () => {
    expect(parseMerchantDescriptor("SPOTIFY P0ABC123").label).toBe("Spotify");
  });

  it("strips a trailing city and country from a Nigerian POS descriptor", () => {
    expect(parseMerchantDescriptor("JUMIA NG LAGOS").label).toBe("Jumia");
    expect(parseMerchantDescriptor("PAYSTACK LAGOS NG").label).toBe("Paystack");
  });

  it("takes the RIGHT side of a known aggregator prefix", () => {
    // The customer bought from Amaka Foods. Square just moved the money.
    const p = parseMerchantDescriptor("SQ *AMAKA FOODS LEKKI");
    expect(p.label).toBe("Amaka Foods");
    expect(p.key).toBe("amakafoods");
  });

  it("takes the LEFT side when the prefix is a brand, not an aggregator", () => {
    // Google is the merchant here; "CLOUD" is the product.
    expect(parseMerchantDescriptor("GOOGLE *CLOUD").label).toBe("Google");
    expect(parseMerchantDescriptor("MICROSOFT*XBOX 8837").label).toBe("Microsoft");
  });

  it("collapses the runs of whitespace acquirers pad with", () => {
    expect(parseMerchantDescriptor("UBER   *TRIP").label).toBe("Uber");
  });
});

describe("parseMerchantDescriptor — a domain in the descriptor short-circuits", () => {
  it("lifts the domain out and names the brand from it", () => {
    const p = parseMerchantDescriptor("APPLE.COM/BILL");
    expect(p.domain).toBe("apple.com");
    expect(p.label).toBe("Apple");
  });

  it("handles a www prefix", () => {
    const p = parseMerchantDescriptor("WWW.KONGA.COM");
    expect(p.domain).toBe("konga.com");
    expect(p.label).toBe("Konga");
  });

  it("handles a country-code second-level domain", () => {
    expect(parseMerchantDescriptor("NETFLIX.COM").domain).toBe("netflix.com");
    expect(parseMerchantDescriptor("BOLT.EU/R/LAGOS").domain).toBe("bolt.eu");
  });

  it("does not invent a domain when there is none", () => {
    expect(parseMerchantDescriptor("POS-NETFLIX-US").domain).toBeNull();
    expect(parseMerchantDescriptor("AMAKA FOODS").domain).toBeNull();
  });
});

describe("parseMerchantDescriptor — admitting there is no merchant", () => {
  /*
   * These must return null rather than a fragment. A row labelled "Pos" or
   * "1234567" would enter the brand catalogue as a merchant, get a coloured tile,
   * and have a logo looked up for it — so a bad parse does not stay cosmetic, it
   * pollutes the catalogue and wastes lookups.
   */
  it("returns null for a descriptor that is only channel words", () => {
    expect(parseMerchantDescriptor("POS ATM WEB").label).toBeNull();
    expect(parseMerchantDescriptor("POS").label).toBeNull();
  });

  it("returns null for a descriptor that is only a reference and a city", () => {
    const p = parseMerchantDescriptor("POS 1234567 LAGOS");
    expect(p.label).toBeNull();
    expect(p.key).toBeNull();
  });

  it("returns null for empty and whitespace input", () => {
    expect(parseMerchantDescriptor(null).label).toBeNull();
    expect(parseMerchantDescriptor(undefined).label).toBeNull();
    expect(parseMerchantDescriptor("").label).toBeNull();
    expect(parseMerchantDescriptor("    ").label).toBeNull();
    expect(parseMerchantDescriptor("***").label).toBeNull();
  });

  it("records what it removed, so a surprising label can be explained", () => {
    const p = parseMerchantDescriptor("POS-NETFLIX-US");
    expect(p.stripped).toContain("POS");
    expect(p.stripped).toContain("US");
  });
});

describe("parseMerchantDescriptor — not destroying real names", () => {
  it("keeps a city that is part of the name rather than a trailing tag", () => {
    // Trailing-only stripping. "Lagos" leads here, so it is the business's name.
    expect(parseMerchantDescriptor("LAGOS BAKERY").label).toBe("Lagos Bakery");
  });

  it("keeps words that could belong to a trading name", () => {
    /*
     * STORE, SHOP, MART and GROUP are deliberately NOT in the noise list. Stripping
     * them reads as tidying and is destructive: "The Body Shop" becomes "The Body".
     */
    expect(parseMerchantDescriptor("THE BODY SHOP").label).toBe("The Body Shop");
    expect(parseMerchantDescriptor("SHOPRITE").label).toBe("Shoprite");
  });

  it("keeps a name containing a numeral", () => {
    /*
     * The digit-RATIO rule, not a flat "contains a digit". A blunter rule deleted
     * 9mobile, T2, O2 and 7Up — all real brands whose names carry a numeral.
     */
    expect(parseMerchantDescriptor("9MOBILE").label).toBe("9mobile");
    expect(parseMerchantDescriptor("7UP BOTTLING").label).toBe("7UP Bottling");
  });

  it("leaves short acronyms in capitals", () => {
    // "KFC" must not become "Kfc".
    expect(parseMerchantDescriptor("KFC IKEJA").label).toBe("KFC");
    expect(parseMerchantDescriptor("DHL EXPRESS").label).toBe("DHL Express");
  });
});

describe("isReferenceToken", () => {
  it("treats a bare number as a reference", () => {
    expect(isReferenceToken("1234567")).toBe(true);
    expect(isReferenceToken("123")).toBe(true);
  });

  it("treats a digit-heavy alphanumeric as a reference", () => {
    expect(isReferenceToken("P0ABC123")).toBe(true);
    expect(isReferenceToken("2H4XY")).toBe(true);
  });

  it("does NOT treat a brand name containing one numeral as a reference", () => {
    expect(isReferenceToken("9mobile")).toBe(false); // 1 digit in 7 = 0.14
    expect(isReferenceToken("T2")).toBe(false); // too short to judge
    expect(isReferenceToken("7Up")).toBe(false);
  });

  it("does not treat a plain word as a reference", () => {
    expect(isReferenceToken("NETFLIX")).toBe(false);
    expect(isReferenceToken("Lagos")).toBe(false);
  });
});

describe("normaliseMerchantKey", () => {
  it("collapses case and punctuation so variants of one merchant share a key", () => {
    expect(normaliseMerchantKey("Netflix")).toBe("netflix");
    expect(normaliseMerchantKey("NET-FLIX!")).toBe("netflix");
    expect(normaliseMerchantKey("Amaka Foods")).toBe("amakafoods");
  });

  it("returns null when nothing survives, rather than an empty string", () => {
    // One thing for callers to check instead of two.
    expect(normaliseMerchantKey("***")).toBeNull();
    expect(normaliseMerchantKey("")).toBeNull();
    expect(normaliseMerchantKey(null)).toBeNull();
  });

  it("gives the same key to two descriptors for the same merchant", () => {
    const a = parseMerchantDescriptor("POS-NETFLIX-US");
    const b = parseMerchantDescriptor("NETFLIX.COM");
    // This is what collapses many descriptor spellings onto one brand row.
    expect(a.key).toBe(b.key);
  });
});

describe("descriptorFor", () => {
  it("prefers the provider's structured merchant name", () => {
    expect(
      descriptorFor({ merchantName: "NETFLIX.COM", description: "something else (subscription)" }),
    ).toBe("NETFLIX.COM");
  });

  it("falls back to the legacy description and strips OUR OWN category suffix", () => {
    /*
     * The old write site appended "(subscription)" itself. Feeding our own
     * formatting back into the parser would make it treat "subscription" as part of
     * the merchant's name.
     */
    expect(descriptorFor({ description: "NETFLIX.COM (subscription)" })).toBe("NETFLIX.COM");
  });

  it("returns null for our own generic placeholder", () => {
    // "Card transaction" carries no merchant information to parse.
    expect(descriptorFor({ description: "Card transaction" })).toBeNull();
    expect(descriptorFor({ description: "card transaction" })).toBeNull();
  });

  it("returns null when there is nothing at all", () => {
    expect(descriptorFor({})).toBeNull();
    expect(descriptorFor({ merchantName: null, description: null })).toBeNull();
    expect(descriptorFor({ merchantName: "   " })).toBeNull();
  });

  it("leaves a human sentence from a funding row intact", () => {
    // Not every card row is a purchase; these must survive to reach the client.
    expect(descriptorFor({ description: "Fund NGN card from wallet" })).toBe(
      "Fund NGN card from wallet",
    );
  });
});
