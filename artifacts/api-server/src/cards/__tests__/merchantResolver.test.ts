import { describe, it, expect } from "vitest";
import {
  chooseBrandMatch,
  EXACT_MIN_SCORE,
  PREFIX_MIN_SCORE,
  type BrandCandidate,
} from "../merchantResolver";

const LIVE = {
  netflix: [
    { brandId: "ideQwN5lBE", claimed: true, domain: "netflix.com", name: "Netflix", _score: 111.4, qualityScore: 0.9999, verified: true },
    { brandId: "idu_p3YzM7", claimed: false, domain: "netflixinvestor.com", name: "Netflix", _score: 33.6, qualityScore: 0.756, verified: false },
  ] as BrandCandidate[],

  amznMktp: [
    { domain: "usbank.com", name: "U.S. Bank", _score: 41.2, qualityScore: 0.96, verified: true },
    { domain: "lidl.com", name: "Lidl", _score: 40.1, qualityScore: 0.90, verified: true },
  ] as BrandCandidate[],

  jumia: [
    { domain: "jumia.com", name: "Jumia", _score: 52.9, qualityScore: 0.61, verified: false },
  ] as BrandCandidate[],

  dstvMultichoice: [
    { domain: "dstv.com", name: "DStv", _score: 95.4, qualityScore: 0.88, verified: true },
  ] as BrandCandidate[],

  amakaFoods: [
    { domain: "5andhalf.com", name: "Amaka", _score: 51.3, qualityScore: 0.55, verified: false },
  ] as BrandCandidate[],

  nineMobileRecharge: [
    { domain: "rechargepayments.com", name: "Recharge", _score: 15.2, qualityScore: 0.7, verified: false },
  ] as BrandCandidate[],

  randomVendor: [
    { domain: "penguinrandomhouse.com", name: "Penguin Random House", _score: 46.0, qualityScore: 0.95, verified: true },
  ] as BrandCandidate[],
};

describe("chooseBrandMatch — accepting a brand", () => {
  it("accepts an exact name match", () => {
    const match = chooseBrandMatch("Netflix", LIVE.netflix);
    expect(match.domain).toBe("netflix.com");
    expect(match.source).toBe("exact");
    expect(match.reviewNeeded).toBe(false);
  });

  it("accepts an exact match even on a low score, because equality is its own evidence", () => {
    const match = chooseBrandMatch("Jumia", LIVE.jumia);
    expect(match.domain).toBe("jumia.com");
    expect(match.source).toBe("exact");
    expect(match.score).toBeLessThan(PREFIX_MIN_SCORE);
  });

  it("accepts a high-scoring prefix match but flags it for review", () => {
    const match = chooseBrandMatch("DSTV Multichoice", LIVE.dstvMultichoice);
    expect(match.domain).toBe("dstv.com");
    expect(match.source).toBe("prefix");
    expect(match.reviewNeeded).toBe(true);
  });

  it("is case- and punctuation-insensitive about the name", () => {
    const match = chooseBrandMatch("netflix", [
      { domain: "netflix.com", name: "NETFLIX!", _score: 120 },
    ]);
    expect(match.domain).toBe("netflix.com");
    expect(match.source).toBe("exact");
  });
});

describe("chooseBrandMatch — refusing to guess", () => {
  it("REFUSES the wrong bank for an Amazon descriptor, despite verified+qualityScore", () => {
    const match = chooseBrandMatch("AMZN Mktp", LIVE.amznMktp);
    expect(match.domain).toBeNull();
    expect(match.source).toBe("unresolved");
    expect(match.rejectedReason).toMatch(/does not corroborate/i);
  });

  it("REFUSES a low-scoring prefix match (the Lagos food vendor case)", () => {
    const match = chooseBrandMatch("Amaka Foods", LIVE.amakaFoods);
    expect(match.domain).toBeNull();
    expect(match.rejectedReason).toMatch(/prefix-only/i);
  });

  it("REFUSES a match whose name is merely CONTAINED in the label", () => {
    const match = chooseBrandMatch("9mobile Recharge", LIVE.nineMobileRecharge);
    expect(match.domain).toBeNull();
    expect(match.source).toBe("unresolved");
  });

  it("REFUSES an unrelated brand for an unknown vendor", () => {
    const match = chooseBrandMatch("Xyzqw Random Vendor", LIVE.randomVendor);
    expect(match.domain).toBeNull();
  });

  it("only considers the top candidate, and does not go hunting for a corroborating one", () => {
    const match = chooseBrandMatch("Netflix", [
      { domain: "unrelated.com", name: "Something Else", _score: 200 },
      { domain: "netflix.com", name: "Netflix", _score: 190 },
    ]);
    expect(match.domain).toBeNull();
  });

  it("rejects a two- or three-character prefix collision", () => {
    const match = chooseBrandMatch("Sq Shop", [{ domain: "sq-vape.ch", name: "SQ", _score: 300 }]);
    expect(match.domain).toBeNull();
  });

  it("returns unresolved rather than throwing on an empty candidate list", () => {
    const match = chooseBrandMatch("Netflix", []);
    expect(match.domain).toBeNull();
    expect(match.source).toBe("unresolved");
    expect(match.rejectedReason).toMatch(/no candidates/i);
  });

  it("returns unresolved when there is no label to search with", () => {
    expect(chooseBrandMatch(null, LIVE.netflix).domain).toBeNull();
    expect(chooseBrandMatch("", LIVE.netflix).domain).toBeNull();
    expect(chooseBrandMatch("   ", LIVE.netflix).domain).toBeNull();
    expect(chooseBrandMatch("***", LIVE.netflix).domain).toBeNull();
  });

  it("survives a candidate with missing or malformed fields", () => {
    expect(chooseBrandMatch("Netflix", [{}]).domain).toBeNull();
    expect(chooseBrandMatch("Netflix", [{ domain: null, name: null }]).domain).toBeNull();
    expect(chooseBrandMatch("Netflix", [{ domain: "not a domain", name: "Netflix" }]).domain).toBeNull();
    expect(
      chooseBrandMatch("Netflix", [{ domain: "netflix.com", name: "Netflix", _score: NaN }]).domain,
    ).toBeNull();
  });

  it("normalises a candidate domain that arrives as a URL", () => {
    const match = chooseBrandMatch("Netflix", [
      { domain: "https://www.netflix.com/browse", name: "Netflix", _score: 120 },
    ]);
    expect(match.domain).toBe("netflix.com");
  });
});

describe("the two thresholds", () => {
  it("holds the exact floor well below the prefix floor", () => {
    expect(EXACT_MIN_SCORE).toBeLessThan(PREFIX_MIN_SCORE);
  });

  it("rejects an exact match that scores below even the low floor", () => {
    const match = chooseBrandMatch("Netflix", [
      { domain: "netflix.com", name: "Netflix", _score: EXACT_MIN_SCORE - 1 },
    ]);
    expect(match.domain).toBeNull();
    expect(match.rejectedReason).toMatch(/score/i);
  });

  it("accepts a prefix match exactly at its floor", () => {
    const match = chooseBrandMatch("Dstv Multichoice", [
      { domain: "dstv.com", name: "DStv", _score: PREFIX_MIN_SCORE },
    ]);
    expect(match.domain).toBe("dstv.com");
  });
});
