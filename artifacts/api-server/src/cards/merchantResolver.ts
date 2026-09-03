/**
 * Finding the brand behind a card merchant descriptor.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE FAILURE MODE THIS IS BUILT AROUND
 * ─────────────────────────────────────────────────────────────────────────────
 * Brandfetch's search endpoint returns a ranked list, and it always returns
 * SOMETHING for a query that is remotely word-like. Measured against the live
 * API while building this:
 *
 *   "AMZN Mktp US*2H4XY"  → usbank.com   (verified: true, qualityScore: 0.96)
 *   "XYZQW RANDOM VENDOR" → penguinrandomhouse.com
 *   "9MOBILE RECHARGE"    → rechargepayments.com
 *   "SQ *AMAKA FOODS"     → 5andhalf.com
 *
 * Note that `verified` and `qualityScore` did NOT protect against the first one.
 * Those fields describe the BRAND — "us bank is a real, well-documented company"
 * — and say nothing about whether it is the right answer to the query. Trusting
 * them would put a US Bank logo on a customer's Amazon charge.
 *
 * On a payment screen that is worse than a blank tile. A logo is an assertion
 * about where someone's money went, and a customer checking an unfamiliar charge
 * is exactly the person who must not be lied to. So the bar is: **if the match
 * cannot be justified, there is no logo.** A drawn tile with correct initials is
 * a perfectly good outcome and the app already renders one.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE RULE, AND WHY IT IS SHAPED THIS WAY
 * ─────────────────────────────────────────────────────────────────────────────
 * A returned brand is accepted only if its own name corroborates the descriptor
 * we searched with, in one of two tiers:
 *
 *   EXACT  — normalised brand name equals the normalised label. Accepted from a
 *            low score, because equality is a strong claim on its own. This is
 *            what keeps "JUMIA NG LAGOS" → jumia.com, which scores only 53
 *            because Brandfetch's record for it is thin.
 *
 *   PREFIX — one normalised name starts with the other. Much weaker, so it needs
 *            a high score AND is flagged for human review. This is what keeps
 *            "DSTV MULTICHOICE" → dstv.com (score 95) while rejecting
 *            "SQ *AMAKA FOODS" → 5andhalf.com (score 51).
 *
 * Anything else is rejected outright. A SUBSTRING rule was tried first and had to
 * be abandoned: a generic word inside the brand's name defeats it, which is
 * precisely how "9mobile Recharge" matched a company called "Recharge" and
 * "Amaka Foods" matched a company whose name contains "Foods".
 *
 * Prefix rather than substring is not arbitrary. Acquirers PREPEND channel noise
 * (which the parser strips) and TRUNCATE from the right, so a real brand name
 * survives at the START of the descriptor. A candidate matching only the tail is
 * matching the wrong part of the string.
 *
 * Verified end to end against the live API on a 22-descriptor set: zero wrong
 * logos, two conservative misses (Steam, Shoprite — both fall back to a correct
 * label on a drawn tile).
 */
import { normaliseDomain } from "../billers/brandLogo";
import { normaliseMerchantKey, type ParsedDescriptor } from "./merchantDescriptor";

/**
 * Public. Sent when configured, though measured NOT to be required by the search
 * endpoint — no id, a fake id and the real id all returned identical bytes.
 * Included anyway so that if Brandfetch begins enforcing it, our traffic is
 * already attributable rather than suddenly blocked.
 */
const CLIENT_ID = process.env.BRANDFETCH_CLIENT_ID?.trim() ?? "";

const SEARCH_ENDPOINT = "https://api.brandfetch.io/v2/search";

/** A search must never hold up the job that called it. */
const SEARCH_TIMEOUT_MS = 6_000;

/**
 * Score floors, calibrated against the live API rather than guessed.
 *
 * The gap between them is the whole point: correct matches clustered at 90-216
 * when they were exact, but exact matches for thinly-documented brands dipped to
 * 53, while the dangerous prefix-only matches sat at 15-64. One floor could not
 * separate those; two tiers with different floors can.
 */
export const EXACT_MIN_SCORE = 40;
export const PREFIX_MIN_SCORE = 85;

/** One candidate from the brand-search response. */
export interface BrandCandidate {
  domain?: string | null;
  name?: string | null;
  /**
   * Brandfetch's own identifier for the brand.
   *
   * Declared but unused. It is in every real response, so leaving it out made the
   * captured fixtures in the tests fail to typecheck against this interface — and
   * the fix is to describe the payload accurately rather than to trim the evidence
   * until it fits. Not used for matching: an id cannot corroborate anything, since
   * we have nothing to compare it against.
   */
  brandId?: string | null;
  /** Relevance of this candidate TO THE QUERY. The only match-quality signal. */
  _score?: number | null;
  /**
   * Properties of the brand, NOT of the match.
   *
   * Deliberately unused by `chooseBrandMatch`. Kept in the type as documentation
   * that they were considered and rejected: `usbank.com` came back for an Amazon
   * descriptor with `verified: true` and `qualityScore: 0.96`.
   */
  verified?: boolean | null;
  qualityScore?: number | null;
  claimed?: boolean | null;
}

export type MerchantResolutionSource =
  | "descriptor"
  | "exact"
  | "prefix"
  | "operator"
  | "unresolved";

export interface MerchantMatch {
  domain: string | null;
  source: MerchantResolutionSource;
  score: number | null;
  /** True when a human should confirm this before it is trusted. */
  reviewNeeded: boolean;
  /** Why a candidate was rejected, for logs and the admin queue. */
  rejectedReason?: string;
}

const UNRESOLVED: MerchantMatch = {
  domain: null,
  source: "unresolved",
  score: null,
  reviewNeeded: false,
};

/**
 * Pick a brand for a label, or refuse to.
 *
 * PURE — no network, no clock, no database. That is deliberate: this function
 * encodes the entire safety argument, so it has to be testable by handing it the
 * exact candidate lists the live API was observed to return.
 */
export function chooseBrandMatch(
  label: string | null | undefined,
  candidates: BrandCandidate[],
): MerchantMatch {
  const target = normaliseMerchantKey(label);
  if (!target) return { ...UNRESOLVED, rejectedReason: "no label to search with" };
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ...UNRESOLVED, rejectedReason: "search returned no candidates" };
  }

  /*
   * Only the top candidate is considered.
   *
   * Walking further down the list to find one that corroborates would be
   * motivated reasoning — it treats "some brand whose name resembles this" as the
   * goal, when the goal is "the brand this descriptor refers to". If the most
   * relevant result does not corroborate, the honest answer is that we do not
   * know. This is what rejects `AMZN Mktp`, whose second and third candidates
   * (lidl.com, and so on) are no better than its first.
   */
  const top = candidates[0];
  const domain = normaliseDomain(top?.domain);
  const brandName = normaliseMerchantKey(top?.name);
  const score = typeof top?._score === "number" && Number.isFinite(top._score) ? top._score : 0;

  if (!domain) return { ...UNRESOLVED, score, rejectedReason: "candidate had no usable domain" };
  if (!brandName) return { ...UNRESOLVED, score, rejectedReason: "candidate had no name" };

  // ── Tier 1: exact name equality ────────────────────────────────────────────
  if (brandName === target && brandName.length >= 3) {
    if (score >= EXACT_MIN_SCORE) {
      return { domain, source: "exact", score, reviewNeeded: false };
    }
    return {
      ...UNRESOLVED,
      score,
      rejectedReason: `exact name match but score ${score.toFixed(1)} < ${EXACT_MIN_SCORE}`,
    };
  }

  // ── Tier 2: one name is a prefix of the other ──────────────────────────────
  const shorter = brandName.length <= target.length ? brandName : target;
  const longer = brandName.length <= target.length ? target : brandName;
  /*
   * Four characters minimum on the shorter side. Below that a prefix collides by
   * accident — "sq", "eb" and "ic" are aggregator noise, and a three-letter
   * prefix would let almost any candidate through.
   */
  if (shorter.length >= 4 && longer.startsWith(shorter)) {
    if (score >= PREFIX_MIN_SCORE) {
      return {
        domain,
        source: "prefix",
        score,
        // Right often enough to show, wrong often enough to check.
        reviewNeeded: true,
      };
    }
    return {
      ...UNRESOLVED,
      score,
      rejectedReason: `prefix-only match and score ${score.toFixed(1)} < ${PREFIX_MIN_SCORE}`,
    };
  }

  return {
    ...UNRESOLVED,
    score,
    rejectedReason: `"${brandName}" does not corroborate "${target}"`,
  };
}

/**
 * Ask Brandfetch which brands match a name.
 *
 * Never throws and never retries. This runs inside a background refresh over many
 * merchants; one unreachable lookup must leave the others alone, and a merchant
 * that fails today is retried on the next scheduled pass anyway.
 *
 * Note this is `api.brandfetch.io`, NOT `cdn.brandfetch.io`. The CDN blocks
 * datacenter traffic as automated traffic — which is why there is no server-side
 * logo probe, documented at length in `billers/brandLogo.ts`. The search API was
 * verified to answer our server normally, so this is a different host with
 * different behaviour rather than a contradiction of that finding.
 */
export async function searchBrands(query: string): Promise<BrandCandidate[]> {
  const term = String(query ?? "").trim();
  if (!term) return [];

  const url =
    `${SEARCH_ENDPOINT}/${encodeURIComponent(term)}` +
    (CLIENT_ID ? `?c=${encodeURIComponent(CLIENT_ID)}` : "");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as unknown;
    return Array.isArray(body) ? (body as BrandCandidate[]) : [];
  } catch {
    // Timeout, DNS, TLS, malformed JSON — all the same to the caller: no answer.
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve a parsed descriptor to a domain.
 *
 * Short-circuits on a domain the merchant put in its own descriptor: that needs
 * no lookup and no scoring, and it is the single most reliable signal available
 * anywhere in this pipeline.
 */
export async function resolveMerchantDomain(
  parsed: Pick<ParsedDescriptor, "label" | "domain">,
): Promise<MerchantMatch> {
  const selfDeclared = normaliseDomain(parsed.domain);
  if (selfDeclared) {
    return { domain: selfDeclared, source: "descriptor", score: null, reviewNeeded: false };
  }
  if (!parsed.label) {
    return { ...UNRESOLVED, rejectedReason: "descriptor yielded no label" };
  }
  const candidates = await searchBrands(parsed.label);
  return chooseBrandMatch(parsed.label, candidates);
}
