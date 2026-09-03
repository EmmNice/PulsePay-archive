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

  it("refuses to hand our own prose to the parser", () => {
    /*
     * Not every card row is a purchase. Null makes the caller fall back to the raw
     * description, which is what a customer should read for a funding.
     */
    expect(descriptorFor({ description: "Fund NGN card from wallet" })).toBeNull();
  });

  it("still returns a mixed-case descriptor when the PROVIDER supplied it", () => {
    /*
     * The case test guards the legacy `description` fallback only. `merchant_name` is
     * a descriptor by definition, whatever its casing, so it is never withheld.
     */
    expect(descriptorFor({ merchantName: "AMZN Mktp US" })).toBe("AMZN Mktp US");
  });
});

describe("the production rows that exposed the prose bug", () => {
  /*
   * ───────────────────────────────────────────────────────────────────────────
   * REGRESSION TEST FOR A BUG FOUND BY READING THE LIVE DATABASE
   * ───────────────────────────────────────────────────────────────────────────
   * These are the EXACT strings sitting in `card_transactions.description` in
   * production. Every one is a sentence this codebase wrote — there were no merchant
   * purchases on the platform yet at all.
   *
   * The first version of this module fed them to the parser and mangled five of six.
   * Two LOSE THE AMOUNT, because the parser strips digit-heavy tokens as
   * authorisation references — right for `P0ABC123`, catastrophic for `₦2,000`:
   *
   *   "Fund from ₦2,000 at rate 1674.75"     →  "Fund From ₦2 At Rate"
   *   "Withdraw to wallet — ₦3,300 received" →  "Withdraw To Wallet — ₦3 Received"
   *
   * The rest silently dropped the word "card", which is on the channel-noise list. A
   * funding row that does not say how much was funded is not a cosmetic defect.
   */
  const PRODUCTION_DESCRIPTIONS = [
    "Fund from ₦2,000 at rate 1674.75",
    "Withdraw to wallet — ₦3,300 received",
    "Monthly card maintenance fee",
    "Fund NGN card from wallet",
    "Provider charge: CARD_DECLINE_FEE (from BUSINESS_WALLET)",
  ];

  for (const description of PRODUCTION_DESCRIPTIONS) {
    it(`leaves ${JSON.stringify(description)} completely alone`, () => {
      // Null from descriptorFor is what makes the route fall back to the raw string.
      expect(descriptorFor({ description })).toBeNull();
    });
  }

  it("still cleans a genuine legacy descriptor in the same column", () => {
    /*
     * The guard must not be so broad that it gives up on the case it was built for.
     * An old merchant row is an all-caps descriptor plus our category suffix.
     */
    const descriptor = descriptorFor({ description: "NETFLIX.COM (subscription)" });
    expect(descriptor).toBe("NETFLIX.COM");
    expect(parseMerchantDescriptor(descriptor).label).toBe("Netflix");
  });

  it("renders every one of them byte-for-byte as stored", () => {
    /*
     * The property rather than the example: what the route actually computes is
     * `parsed.label ?? description`, so this asserts the whole fallback chain, not
     * just the guard in isolation.
     */
    for (const description of PRODUCTION_DESCRIPTIONS) {
      const parsed = parseMerchantDescriptor(descriptorFor({ description }));
      expect(parsed.label ?? description).toBe(description);
    }
  });
});
