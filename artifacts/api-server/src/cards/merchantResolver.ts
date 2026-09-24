import { normaliseDomain } from "../billers/brandLogo";
import { normaliseMerchantKey, type ParsedDescriptor } from "./merchantDescriptor";

const CLIENT_ID = process.env.BRANDFETCH_CLIENT_ID?.trim() ?? "";

const SEARCH_ENDPOINT = "https://api.brandfetch.io/v2/search";

const SEARCH_TIMEOUT_MS = 6_000;

export const EXACT_MIN_SCORE = 40;
export const PREFIX_MIN_SCORE = 85;

export interface BrandCandidate {
  domain?: string | null;
  name?: string | null;
  brandId?: string | null;
  _score?: number | null;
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
  reviewNeeded: boolean;
  rejectedReason?: string;
}

const UNRESOLVED: MerchantMatch = {
  domain: null,
  source: "unresolved",
  score: null,
  reviewNeeded: false,
};

export function chooseBrandMatch(
  label: string | null | undefined,
  candidates: BrandCandidate[],
): MerchantMatch {
  const target = normaliseMerchantKey(label);
  if (!target) return { ...UNRESOLVED, rejectedReason: "no label to search with" };
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ...UNRESOLVED, rejectedReason: "search returned no candidates" };
  }

  const top = candidates[0];
  const domain = normaliseDomain(top?.domain);
  const brandName = normaliseMerchantKey(top?.name);
  const score = typeof top?._score === "number" && Number.isFinite(top._score) ? top._score : 0;

  if (!domain) return { ...UNRESOLVED, score, rejectedReason: "candidate had no usable domain" };
  if (!brandName) return { ...UNRESOLVED, score, rejectedReason: "candidate had no name" };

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

  const shorter = brandName.length <= target.length ? brandName : target;
  const longer = brandName.length <= target.length ? target : brandName;
  if (shorter.length >= 4 && longer.startsWith(shorter)) {
    if (score >= PREFIX_MIN_SCORE) {
      return {
        domain,
        source: "prefix",
        score,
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
    return [];
  } finally {
    clearTimeout(timer);
  }
}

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
