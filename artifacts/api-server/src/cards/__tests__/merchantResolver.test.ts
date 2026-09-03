/**
 * The merchant brand match rule.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THESE FIXTURES ARE REAL
 * ─────────────────────────────────────────────────────────────────────────────
 * Every candidate list below was captured from live `api.brandfetch.io/v2/search`
 * responses while this was being built, including the scores. That matters more
 * than usual here: the whole safety argument rests on which numbers the API
 * actually returns for good and bad matches, and a hand-invented fixture would let
 * me prove whatever threshold I had already chosen.
 *
 * The most important case in this file is `usbank.com` for an Amazon descriptor.
 * It came back with `verified: true` and `qualityScore: 0.96`, so any rule that
 * trusted those fields would have put a US Bank logo on a customer's Amazon
 * charge. It is a regression test against a specific wrong instinct.
 */
import { describe, it, expect } from "vitest";
import {
  chooseBrandMatch,
  EXACT_MIN_SCORE,
  PREFIX_MIN_SCORE,
  type BrandCandidate,
} from "../merchantResolver";

/** Captured from the live API. */
const LIVE = {
  netflix: [
    { brandId: "ideQwN5lBE", claimed: true, domain: "netflix.com", name: "Netflix", _score: 111.4, qualityScore: 0.9999, verified: true },
    { brandId: "idu_p3YzM7", claimed: false, domain: "netflixinvestor.com", name: "Netflix", _score: 33.6, qualityScore: 0.756, verified: false },
  ] as BrandCandidate[],

  /*
   * The dangerous one. Query was "AMZN Mktp" — an abbreviation no index resolves —
   * and the top hit is an unrelated bank that the API is confident IS a real brand.
   */
  amznMktp: [
    { domain: "usbank.com", name: "U.S. Bank", _score: 41.2, qualityScore: 0.96, verified: true },
    { domain: "lidl.com", name: "Lidl", _score: 40.1, qualityScore: 0.90, verified: true },
  ] as BrandCandidate[],

  /** Thin index record, so a LOW score on a match that is nonetheless exactly right. */
  jumia: [
    { domain: "jumia.com", name: "Jumia", _score: 52.9, qualityScore: 0.61, verified: false },
  ] as BrandCandidate[],

  /** Prefix match, high score, genuinely correct. */
  dstvMultichoice: [
    { domain: "dstv.com", name: "DStv", _score: 95.4, qualityScore: 0.88, verified: true },
  ] as BrandCandidate[],

  /** Prefix match, low score, catastrophically wrong — a Lagos food vendor. */
  amakaFoods: [
    { domain: "5andhalf.com", name: "Amaka", _score: 51.3, qualityScore: 0.55, verified: false },
  ] as BrandCandidate[],

  /** A generic word inside the brand name — what killed the substring rule. */
  nineMobileRecharge: [
    { domain: "rechargepayments.com", name: "Recharge", _score: 15.2, qualityScore: 0.7, verified: false },
  ] as BrandCandidate[],

  /** No relationship whatsoever to the query. */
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
    /*
     * Jumia scores 52.9 — below where any single-threshold rule would sit. It is
     * accepted because the brand's name and the parsed label are the SAME STRING,
     * which is a stronger claim than relevance ranking. Losing this would mean no
     * logo for one of the largest merchants Nigerian customers actually use.
     */
    const match = chooseBrandMatch("Jumia", LIVE.jumia);
    expect(match.domain).toBe("jumia.com");
    expect(match.source).toBe("exact");
    expect(match.score).toBeLessThan(PREFIX_MIN_SCORE);
  });

  it("accepts a high-scoring prefix match but flags it for review", () => {
    const match = chooseBrandMatch("DSTV Multichoice", LIVE.dstvMultichoice);
    expect(match.domain).toBe("dstv.com");
    expect(match.source).toBe("prefix");
    // Right often enough to show, wrong often enough to check.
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
    /*
     * The regression test this module exists for. `verified: true` and
     * `qualityScore: 0.96` are properties of U.S. Bank as a company; they say
     * nothing about whether it answers "AMZN Mktp". A rule that read them would
     * ship a US Bank logo onto an Amazon charge.
     */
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
    /*
     * "Recharge" appears inside "9mobile Recharge", so a substring rule accepted
     * `rechargepayments.com` as the brand for a Nigerian mobile network. Prefix
     * matching rejects it: the brand name has to appear at the START of what the
     * parser kept, because acquirers prepend noise and truncate from the right.
     */
    const match = chooseBrandMatch("9mobile Recharge", LIVE.nineMobileRecharge);
    expect(match.domain).toBeNull();
    expect(match.source).toBe("unresolved");
  });

  it("REFUSES an unrelated brand for an unknown vendor", () => {
    const match = chooseBrandMatch("Xyzqw Random Vendor", LIVE.randomVendor);
    expect(match.domain).toBeNull();
  });

  it("only considers the top candidate, and does not go hunting for a corroborating one", () => {
    /*
     * Walking the list to find something that corroborates would be motivated
     * reasoning: it optimises for "some brand resembling this text" rather than
     * "the brand this descriptor means". Here the SECOND entry would match
     * perfectly and must still be ignored.
     */
    const match = chooseBrandMatch("Netflix", [
      { domain: "unrelated.com", name: "Something Else", _score: 200 },
      { domain: "netflix.com", name: "Netflix", _score: 190 },
    ]);
    expect(match.domain).toBeNull();
  });

  it("rejects a two- or three-character prefix collision", () => {
    // "sq" is an aggregator token; a short prefix would let almost anything pass.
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
    // Punctuation only normalises to nothing.
    expect(chooseBrandMatch("***", LIVE.netflix).domain).toBeNull();
  });

  it("survives a candidate with missing or malformed fields", () => {
    // The API is external; a shape change must not throw inside a webhook path.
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
    /*
     * Not a tautology — it is the finding. One threshold could not separate correct
     * from dangerous, because correct-but-thinly-documented exact matches (Jumia,
     * 53) score LOWER than dangerous prefix matches (Shoprite, 64). Two tiers can,
     * because they are answering different questions.
     */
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
