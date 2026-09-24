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
    const p = parseMerchantDescriptor("SQ *AMAKA FOODS LEKKI");
    expect(p.label).toBe("Amaka Foods");
    expect(p.key).toBe("amakafoods");
  });

  it("takes the LEFT side when the prefix is a brand, not an aggregator", () => {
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
    expect(parseMerchantDescriptor("LAGOS BAKERY").label).toBe("Lagos Bakery");
  });

  it("keeps words that could belong to a trading name", () => {
    expect(parseMerchantDescriptor("THE BODY SHOP").label).toBe("The Body Shop");
    expect(parseMerchantDescriptor("SHOPRITE").label).toBe("Shoprite");
  });

  it("keeps a name containing a numeral", () => {
    expect(parseMerchantDescriptor("9MOBILE").label).toBe("9mobile");
    expect(parseMerchantDescriptor("7UP BOTTLING").label).toBe("7UP Bottling");
  });

  it("leaves short acronyms in capitals", () => {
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
    expect(isReferenceToken("9mobile")).toBe(false);
    expect(isReferenceToken("T2")).toBe(false);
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
    expect(normaliseMerchantKey("***")).toBeNull();
    expect(normaliseMerchantKey("")).toBeNull();
    expect(normaliseMerchantKey(null)).toBeNull();
  });

  it("gives the same key to two descriptors for the same merchant", () => {
    const a = parseMerchantDescriptor("POS-NETFLIX-US");
    const b = parseMerchantDescriptor("NETFLIX.COM");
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
    expect(descriptorFor({ description: "NETFLIX.COM (subscription)" })).toBe("NETFLIX.COM");
  });

  it("returns null for our own generic placeholder", () => {
    expect(descriptorFor({ description: "Card transaction" })).toBeNull();
    expect(descriptorFor({ description: "card transaction" })).toBeNull();
  });

  it("returns null when there is nothing at all", () => {
    expect(descriptorFor({})).toBeNull();
    expect(descriptorFor({ merchantName: null, description: null })).toBeNull();
    expect(descriptorFor({ merchantName: "   " })).toBeNull();
  });

  it("refuses to hand our own prose to the parser", () => {
    expect(descriptorFor({ description: "Fund NGN card from wallet" })).toBeNull();
  });

  it("still returns a mixed-case descriptor when the PROVIDER supplied it", () => {
    expect(descriptorFor({ merchantName: "AMZN Mktp US" })).toBe("AMZN Mktp US");
  });
});

describe("the production rows that exposed the prose bug", () => {
  const PRODUCTION_DESCRIPTIONS = [
    "Fund from ₦2,000 at rate 1674.75",
    "Withdraw to wallet — ₦3,300 received",
    "Monthly card maintenance fee",
    "Fund NGN card from wallet",
    "Provider charge: CARD_DECLINE_FEE (from BUSINESS_WALLET)",
  ];

  for (const description of PRODUCTION_DESCRIPTIONS) {
    it(`leaves ${JSON.stringify(description)} completely alone`, () => {
      expect(descriptorFor({ description })).toBeNull();
    });
  }

  it("still cleans a genuine legacy descriptor in the same column", () => {
    const descriptor = descriptorFor({ description: "NETFLIX.COM (subscription)" });
    expect(descriptor).toBe("NETFLIX.COM");
    expect(parseMerchantDescriptor(descriptor).label).toBe("Netflix");
  });

  it("renders every one of them byte-for-byte as stored", () => {
    for (const description of PRODUCTION_DESCRIPTIONS) {
      const parsed = parseMerchantDescriptor(descriptorFor({ description }));
      expect(parsed.label ?? description).toBe(description);
    }
  });
});
