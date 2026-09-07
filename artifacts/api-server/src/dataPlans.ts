/**
 * The mobile data catalogue, from the provider rather than from a hardcoded list.
 *
 * ## What was wrong
 *
 * Three separate problems met in this one flow.
 *
 * **The catalogue was invented.** The plans the customer saw lived in a constant
 * inside a React page — five MTN bundles at prices that were never right for long,
 * with locally-invented ids like `"mtn-3"`. The mobile app carried a *different*
 * hardcoded list with different ids and different prices. Neither id means anything
 * to 9PSB, whose catalogue is keyed by its own `productId`, so `"MTN:mtn-3"` could
 * never resolve at the provider.
 *
 * **The purchase was broken.** The web page posted `{ network, phoneNumber, planId }`
 * while the contract requires `amount` as well, so zod rejected every single web
 * data purchase before it reached the handler.
 *
 * **The price came from the client.** `POST /api/data/topup` did
 * `parseFloat(input.amount)` and debited that, with no server-side plan to check it
 * against. A caller could ask for the 20GB plan and name their own price.
 *
 * ## What this does
 *
 * 9PSB already exposes the real catalogue — `GET /vas/api/v1/topup/dataPlans?phone=`
 * — and the wrapper for it (`psbVas.getDataPlans`) had been sitting in the codebase
 * unused. This module makes it the source of truth: the catalogue is fetched,
 * normalised, cached briefly, and the price for a purchase is read from it rather
 * than from the request body.
 *
 * ## Honest unavailability
 *
 * When the VAS credentials are absent the catalogue is genuinely unknown, and this
 * says so rather than falling back to a stale hardcoded list. Showing prices we
 * cannot honour is how a customer gets debited for a bundle that never arrives —
 * and the plans previously shown could not have been fulfilled at all.
 *
 * ## Why plans are keyed by phone number
 *
 * 9PSB derives the network from the MSISDN, so the catalogue call takes a phone
 * number, not a network name. That is also a useful property: the plans shown are
 * the plans that number can actually buy.
 */
import * as psbVas from "./psb-vas.js";
import { recordProviderFailure } from "./providerDiag.js";
import {
  isVtpassOnlyNetwork,
  vtpassDataPlans,
  vtpassMnoDataPlans,
} from "./billers/vtpassDataPlans.js";
import { detectNetwork } from "@workspace/nigeria";
import { providersFor } from "./payment/config/ProviderCapabilities.js";

/** How PulsePay describes a bundle to its own clients. */
export interface NormalisedDataPlan {
  /** The PROVIDER's product id. The only id that can complete a purchase. */
  planId: string;
  /** e.g. "1GB", "500MB" — as the provider names it, in full. */
  size: string;
  /**
   * The size alone, for the big text on a tile: "135MB" out of
   * "135MB (WhatsApp, Twitter, Facebook,TikTok, snapchat, Telegram,Instagram, Threads
   * and GloTV)".
   *
   * The provider packs the whole marketing description into one field, and rendering
   * it raw as a tile title produced eight-line cards a customer could not scan. The
   * headline and the detail are split here rather than in each client so both show the
   * same thing and neither has to parse provider prose.
   */
  headline: string;
  /** Whatever the provider said beyond the size, or null. Rendered small, or on tap. */
  detail: string | null;
  /** e.g. "30 Days", "1 Day". */
  validity: string;
  /** Validity as a number of days, or null when the provider's wording is unparseable. */
  days: number | null;
  /** Naira, as a number, derived from the provider's amount. */
  price: number;
  /** Coarse grouping, kept for compatibility. Prefer `bucket`. */
  cadence: DataPlanCadence;
  /** The duration group a customer picks from. */
  bucket: DataPlanBucketId;
  /** Provider's own label, kept for display when it says more than size alone. */
  label: string;
}

export type DataPlanCadence = "daily" | "weekly" | "monthly" | "extended";

/**
 * The duration groups a customer chooses between.
 *
 * Finer than `cadence` deliberately. `cadence` put every 1-, 2- and 3-day plan into a
 * single "daily" bucket, so a screen built on it could not offer "1 day" and "2 days"
 * as separate choices — and every plan for every duration was rendered at once, which
 * is the long unreadable dump this replaces. A bank asks for the duration first and
 * then shows what is available for it.
 */
export type DataPlanBucketId = "day1" | "day2_3" | "weekly" | "monthly" | "extended";

export interface DataPlanBucket {
  id: DataPlanBucketId;
  /** The tab label. */
  label: string;
  /** Secondary text, so a customer knows what falls inside the group. */
  hint: string;
  /** How many plans are in it. Clients drop empty groups rather than showing dead tabs. */
  count: number;
}

/** Display order and copy for the groups. Defined once, server-side, so clients agree. */
const BUCKET_DEFS: readonly { id: DataPlanBucketId; label: string; hint: string }[] = [
  { id: "day1", label: "1 day", hint: "24 hours" },
  { id: "day2_3", label: "2–3 days", hint: "A couple of days" },
  { id: "weekly", label: "Weekly", hint: "4 to 10 days" },
  { id: "monthly", label: "Monthly", hint: "About a month" },
  { id: "extended", label: "Longer", hint: "Over two months" },
];

export interface DataPlanCatalogue {
  /** False when the provider could not be asked; `plans` is then empty. */
  available: boolean;
  /** Why it is unavailable, for the client to show and an admin to read. */
  reason?: string;
  network: string | null;
  plans: NormalisedDataPlan[];
  /** Non-empty duration groups, in display order. */
  buckets: DataPlanBucket[];
  /** Where these came from. Never anything but "provider" when available. */
  source: "provider";
  fetchedAt: string;
}

/**
 * Validity prose → a number of days.
 *
 * The provider supplies no numeric duration, only strings, and in several shapes:
 * "1 Day", "30 Days", "30days", "1 Month", "2 Weeks", "1 Year". A number is what a UI
 * needs to group and sort, and re-parsing the prose in each client is how two clients
 * end up disagreeing about what "weekly" means.
 *
 * Months are 30 days and years 365 — approximations, and safe ones: the value is used
 * for grouping and ordering, never to tell a customer when their bundle expires. The
 * provider's own `validity` string is what gets displayed.
 */
export function parseValidityDays(validity: string): number | null {
  const v = String(validity ?? "").toLowerCase();

  const years = v.match(/(\d+)\s*(?:year|yr|annual)/);
  if (years) return Number(years[1]) * 365;

  const months = v.match(/(\d+)\s*month/);
  if (months) return Number(months[1]) * 30;
  if (/\bmonthly\b/.test(v)) return 30;

  const weeks = v.match(/(\d+)\s*week/);
  if (weeks) return Number(weeks[1]) * 7;
  if (/\bweek(ly)?\b/.test(v)) return 7;

  /*
   * ── 9PSB'S ABBREVIATED FORMS ───────────────────────────────────────────────
   *
   * `GET /vas/api/v1/topup/dataPlans` returns validity strings the patterns above cannot read:
   *
   *   "XT300Wkly"    weekly   → was returning null
   *   "XD500Wkly"    weekly   → was returning null
   *   "XD1000Mthly"  monthly  → was returning null
   *
   * Unparsed meant `bucketForDays(null)` → `monthly`, so the four *weekly* MTN plans in a real
   * catalogue were filed under Monthly. A customer filtering by "Weekly" could not see plans that
   * are weekly, and would find them in a group whose heading is wrong about them.
   *
   * ## Why these do NOT capture the leading digits
   *
   * This is the trap. In `XT300Wkly` the `300` is the plan's PRICE code — XtraTalk ₦300 — not a
   * count of weeks. Reusing the `(\d+)\s*week` shape above, or expanding "Wkly" into the word
   * "week" in place, would read it as 300 weeks and file a weekly bundle under `extended` with a
   * five-and-a-half-year validity. So these match the bare token only and return the fixed period
   * the abbreviation denotes.
   *
   * Placed AFTER the numeric patterns so a spelled-out "2 weeks" still wins with its real count.
   */
  /*
   * The trailing "y" is OPTIONAL, because 9PSB truncates it.
   *
   * The same catalogue contains both spellings, apparently at a length limit:
   *
   *   "XD5000Mthly"    → matched
   *   "XD10000Mthl"    → did NOT match, six plans affected
   *   "XT20000Mthl"    → did NOT match
   *
   * The truncated ones landed in `monthly` anyway, but by the null FALLBACK rather than by being
   * understood — so the right answer was arriving for the wrong reason, and any future change to
   * the fallback would have silently moved six real plans.
   */
  if (/m(?:th|nth)ly?/.test(v)) return 30;
  if (/wkly?|wks?\b/.test(v)) return 7;

  /*
   * ── "SME" IS NOT A DURATION ────────────────────────────────────────────────
   *
   * Two plans in the live catalogue carry `validity: "SME"` — 35GB at ₦13,500 and 90GB at ₦40,000.
   * It names the PRODUCT TYPE (MTN's SME data range), not a period, so there is genuinely nothing
   * to parse and null is the correct answer rather than a parsing miss.
   *
   * Deliberately NOT guessed at. MTN's SME bundles are commonly 30 days, and returning 30 here
   * would put a confident number on a screen that we invented — the same class of mistake as the
   * fabricated meter token this codebase already removed once. `bucketForDays(null)` files it under
   * `monthly`, which is where a customer is most likely to look, and the plan still shows its own
   * "SME" validity text so nobody is told a duration we do not know.
   *
   * Note `"SME_90days"` DOES parse, to 90, via the day pattern above — so the ones 9PSB qualifies
   * are read correctly and only the bare token is unknown. Worth asking them to qualify the other
   * two the same way.
   */

  const days = v.match(/(\d+)\s*day/);
  if (days) return Number(days[1]);
  if (/\b(24\s*h(ou)?rs?|daily)\b/.test(v)) return 1;

  return null;
}

/**
 * Which group a plan belongs in.
 *
 * A plan whose duration cannot be parsed goes to `monthly`, matching what
 * `classifyCadence` already did with the same case: monthly is the commonest shape, so
 * an unknown plan lands where a customer is most likely to be looking rather than in a
 * group of oddities they will never open.
 */
export function bucketForDays(days: number | null): DataPlanBucketId {
  if (days === null || !Number.isFinite(days)) return "monthly";
  if (days <= 1) return "day1";
  if (days <= 3) return "day2_3";
  if (days <= 10) return "weekly";
  if (days <= 62) return "monthly";
  return "extended";
}

/**
 * Split the provider's bundle name into a headline and the rest.
 *
 * "135MB (WhatsApp, Twitter, …)" → `{ headline: "135MB", detail: "WhatsApp, Twitter, …" }`.
 * "1.5GB + 1GB YouTube Night" → `{ headline: "1.5GB", detail: "+ 1GB YouTube Night" }`.
 * "6GB Weekly Plan" → `{ headline: "6GB", detail: "Weekly Plan" }`.
 *
 * Anything with no recognisable size is returned whole as the headline, because a
 * guess that drops half of an unrecognised name is worse than a long title.
 */
export function splitBundleName(size: string): { headline: string; detail: string | null } {
  const raw = String(size ?? "").trim();
  if (!raw) return { headline: "Data", detail: null };

  // The leading quantity: 500MB, 1GB, 1.5GB, 750 MB.
  const match = raw.match(/^(\d+(?:\.\d+)?\s*(?:kb|mb|gb|tb))\b/i);
  if (!match) return { headline: raw, detail: null };

  const headline = match[1]!.replace(/\s+/g, "").toUpperCase();
  const rest = raw
    .slice(match[0].length)
    .replace(/^[\s(]+/, "")
    .replace(/[\s)]+$/, "")
    .trim();
  return { headline, detail: rest || null };
}

/** Group the plans, dropping empty groups so no dead tab is offered. */
export function bucketsFor(plans: NormalisedDataPlan[]): DataPlanBucket[] {
  return BUCKET_DEFS.map((def) => ({
    ...def,
    count: plans.filter((p) => p.bucket === def.id).length,
  })).filter((b) => b.count > 0);
}

/**
 * Bucket a plan by how long it lasts.
 *
 * The customer asked for daily / weekly / monthly groupings, and 9PSB does not
 * supply a category — only a validity string. Parsing days out of that is the only
 * way to group them, and it has to tolerate the several shapes providers use
 * ("30 Days", "30days", "1 Month", "7 Day").
 */
export function classifyCadence(validity: string): DataPlanCadence {
  const v = validity.toLowerCase();

  // Months first: "1 Month" would otherwise match no day pattern at all.
  const monthMatch = v.match(/(\d+)\s*month/);
  if (monthMatch) {
    const months = Number(monthMatch[1]);
    return months <= 1 ? "monthly" : "extended";
  }
  if (/\byear|annual\b/.test(v)) return "extended";
  if (/\bweek\b/.test(v)) {
    const weekMatch = v.match(/(\d+)\s*week/);
    const weeks = weekMatch ? Number(weekMatch[1]) : 1;
    return weeks <= 1 ? "weekly" : "monthly";
  }

  /*
   * 9PSB's abbreviated forms — "XT300Wkly", "XD1000Mthly". See the same block in
   * `parseValidityDays` for the full account, including why these must not capture the leading
   * digits (the 300 in "XT300Wkly" is a price code, not a count of weeks).
   *
   * Both functions needed this independently: `\bweek\b` above cannot match "wkly", so these plans
   * fell through to the `return "monthly"` default. Monthly happened to be right for `Mthly` and
   * wrong for `Wkly`, which is the worst kind of bug — half the cases silently correct.
   */
  if (/m(?:th|nth)ly?/.test(v)) return "monthly";
  if (/wkly?|wks?\b/.test(v)) return "weekly";

  const dayMatch = v.match(/(\d+)\s*day/);
  const days = dayMatch ? Number(dayMatch[1]) : NaN;
  if (!Number.isFinite(days)) return "monthly"; // unknown shape: the common case
  if (days <= 3) return "daily";
  if (days <= 10) return "weekly";
  if (days <= 62) return "monthly";
  return "extended";
}

/** Turn the provider's row into ours, or null if it is unusable. */
function normalise(raw: psbVas.DataPlan): NormalisedDataPlan | null {
  const planId = String(raw.productId ?? "").trim();
  if (!planId) return null;

  // The provider sends amount as a string, sometimes with separators.
  const price = Number(String(raw.amount ?? "").replace(/[^\d.]/g, ""));
  if (!Number.isFinite(price) || price <= 0) return null;

  const size = String(raw.dataBundle ?? "").trim() || "Data";
  const validity = String(raw.validity ?? "").trim() || "—";
  const days = parseValidityDays(validity);
  const { headline, detail } = splitBundleName(size);

  return {
    planId,
    size,
    headline,
    detail,
    validity,
    days,
    price,
    cadence: classifyCadence(validity),
    bucket: bucketForDays(days),
    label: size,
  };
}

/**
 * Cache entry per network.
 *
 * A catalogue is not per-customer, so it is cached by the network the number
 * belongs to rather than by the number itself — otherwise every customer pays the
 * latency of a fresh provider call. Short TTL because bundle pricing does change,
 * and a stale price here becomes a failed purchase rather than a wrong debit (the
 * amount is re-derived from the catalogue at purchase time either way).
 */
const CACHE_TTL_MS = 30 * 60 * 1000;

interface CacheEntry {
  plans: NormalisedDataPlan[];
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Test seam — the cache is module-global. */
export function resetDataPlanCache(): void {
  cache.clear();
}

/**
 * Sort by duration group, then cheapest first inside it.
 *
 * Ordered on `bucket` rather than `cadence` so the sequence matches the tabs the
 * customer is choosing between — otherwise a 1-day and a 3-day plan interleave inside
 * what the UI presents as two separate groups.
 */
function sortPlans(plans: NormalisedDataPlan[]): NormalisedDataPlan[] {
  const order: Record<DataPlanBucketId, number> = {
    day1: 0,
    day2_3: 1,
    weekly: 2,
    monthly: 3,
    extended: 4,
  };
  return [...plans].sort(
    (a, b) => order[a.bucket] - order[b.bucket] || a.price - b.price,
  );
}

/**
 * The bundles this phone number can buy.
 *
 * Never throws: a provider failure yields `available: false` with the reason, so a
 * caller cannot mistake an outage for an empty catalogue.
 */
export async function getDataPlanCatalogue(phone: string): Promise<DataPlanCatalogue> {
  const now = new Date();
  const base = { source: "provider" as const, fetchedAt: now.toISOString() };

  /*
   * ── WHOSE CATALOGUE IS THIS, ACCORDING TO THE CONFIGURATION? ─────────────────
   *
   * This module asked 9PSB unconditionally. `PROVIDER_BILLS` (and legacy `BILL_PROVIDER`) decides
   * which provider VENDS a bill, and the catalogue simply did not consult it — so an operator who
   * pinned bills to VTpass still had every data plan LIST come from 9PSB, priced by 9PSB, with plan
   * ids only 9PSB understands. The setting appeared to do nothing for data, because for the half
   * that chooses the product it genuinely did nothing.
   *
   * That is not a cosmetic inconsistency. The price a customer is charged comes from whichever
   * catalogue answered, and the vend has to go to the provider that published the plan id. Reading
   * the catalogue from one provider while the chain is pinned to another guarantees they disagree.
   *
   * So the configured order is honoured: if 9PSB is not in the bills chain, its catalogue is not
   * consulted either, and VTpass supplies the bundles with tagged plan ids so the vend follows.
   */
  const chain = providersFor("bills");
  const psbInChain = chain.includes("psb");

  if (!psbInChain) {
    const routed = networkForFallback(await networkNameFor(phone), phone);
    const plans = routed
      ? await vtpassMnoDataPlans(routed).catch((e: any) => {
          console.warn(`[DataPlans] VTpass catalogue failed for ${routed}: ${e?.message}`);
          return [] as NormalisedDataPlan[];
        })
      : [];
    if (plans.length) {
      console.log(
        `[DataPlans] bills chain is [${chain.join(" → ")}] — 9PSB is not in it, ` +
          `so ${routed} bundles come from VTpass (${plans.length}).`,
      );
      cache.set(routed ?? `phone:${phone}`, { plans, fetchedAt: Date.now() });
      return { ...base, available: true, network: routed, plans, buckets: bucketsFor(plans) };
    }
    return {
      ...base,
      available: false,
      reason: routed
        ? `We do not sell data bundles for ${routed} yet.`
        : "We could not load data bundles just now. Please try again shortly.",
      network: routed,
      plans: [],
      buckets: [],
    };
  }

  if (!psbVas.psbVasEnabled) {
    /*
     * 9PSB is what identifies the network from the MSISDN, so with it unconfigured there is no way to
     * know which VTpass service to ask — the fallback below needs a network name to work from. Stated
     * rather than silently returning empty, because "not configured" and "nothing to sell" are
     * different problems and only one of them is an operator's to fix.
     */
    return {
      ...base,
      available: false,
      reason:
        /*
         * PulsePay's voice, not a supply-chain disclosure. Was "provided by our telecoms partner,
         * which is not configured on this deployment" — which tells a customer we buy from somebody
         * else AND leaks that our own deployment is misconfigured. Neither is theirs to carry.
         */
        "Data bundles are unavailable right now. Please try again shortly.",
      network: null,
      plans: [],
      buckets: [],
    };
  }

  const network = await networkNameFor(phone);

  /*
   * The FULL number when the network is unknown, not its last four digits.
   *
   * This was `phone:${phone.slice(-4)}`. Two different numbers on two different
   * networks that happen to end in the same four digits — which is one in ten
   * thousand, so routine at any real volume — shared a single cache entry for
   * thirty minutes. A Glo customer could be shown MTN's catalogue, pick a bundle
   * that does not exist on their line, and be debited for it.
   *
   * The last-four was presumably an attempt not to hold whole numbers in a
   * module-global map. That is a fair instinct and the wrong trade: this cache is
   * in-process memory that already holds the plans fetched for that number, and a
   * mispriced bundle costs a customer money.
   */
  const cacheKey = network ?? `phone:${phone}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return {
      ...base,
      available: true,
      network,
      plans: cached.plans,
      buckets: bucketsFor(cached.plans),
      fetchedAt: new Date(cached.fetchedAt).toISOString(),
    };
  }

  try {
    const raw = await psbVas.getDataPlans(phone);
    const plans = sortPlans(raw.map(normalise).filter((p): p is NormalisedDataPlan => p !== null));

    if (!plans.length) {
      /*
       * ── THIS BRANCH USED TO BE SILENT ──────────────────────────────────────
       *
       * It is reached when the provider answered successfully and we ended up with
       * nothing usable, which has two very different causes that the customer-facing
       * message cannot distinguish:
       *
       *   1. the provider genuinely has no bundles for this line (a network we do
       *      not sell, or a sandbox tenancy that only stocks MTN), or
       *   2. `normalise()` dropped every row because the field names differ from the
       *      ones it reads — `product_id` instead of `productId`, `price` instead of
       *      `amount` — in which case the bundles ARE there and we cannot see them.
       *
       * Nothing was logged here and `recordProviderFailure` was not called, so case 2
       * was invisible: provider diagnostics showed a healthy endpoint while every
       * customer on that network saw "unavailable". Logging the SHAPE of what came
       * back — keys only, never values, since this is a live customer's catalogue —
       * makes the difference readable from one production hit.
       */
      const shape = Array.isArray(raw)
        ? raw.length === 0
          ? "empty array"
          : `array[${raw.length}] with keys: ${Object.keys(raw[0] ?? {}).join(", ") || "(none)"}`
        : `not an array: ${typeof raw}`;
      console.warn(
        `[DataPlans] Provider returned no USABLE bundles (network=${network ?? "unknown"}). ` +
        `Raw payload ${shape}. If keys are present but unrecognised, normalise() is ` +
        `dropping them — compare against productId/amount/validity.`,
      );

      /*
       * Say which of the two it is, as far as we can tell.
       *
       * `psb-vas` only sells MTN, Airtel, Glo and 9mobile. A Smile or Spectranet
       * line legitimately has nothing, and blaming "our telecoms partner" for that
       * tells the customer something is broken when the honest answer is that we do
       * not sell it. That was on the reported list as SMILE showing an error.
       */
      const supported = ["MTN", "AIRTEL", "GLO", "9MOBILE"];
      /*
       * An EMPTY string is "we could not tell", not "a network we do not sell".
       *
       * This tested `network !== null`, so when the provider's network lookup answered
       * with `""` the row fell into the unsupported branch and the customer was told
       * "We do not sell data bundles for  yet." — with a blank where the network name
       * should be, which reads as a broken app rather than an honest limitation.
       * Trimming first means only a genuinely NAMED network we do not stock gets the
       * "we do not sell this" wording.
       */
      const named = typeof network === "string" ? network.trim() : "";
      const unsupportedNetwork = named !== "" && !supported.includes(named.toUpperCase());

      /*
       * ── FALL BACK TO VTPASS FOR THE NETWORKS 9PSB DOES NOT SELL ────────────
       *
       * This branch used to end here, telling the customer "We do not sell data bundles for SMILE
       * yet." That was honest when 9PSB was the only provider. It stopped being true the moment
       * VTpass was wired in: VTpass sells `smile-direct` and `spectranet`, and `vtpass-bills.ts`
       * can vend them — but the catalogue never offered them, so the capability was unreachable
       * from either app. A product you can vend but cannot display is not a product.
       *
       * Deliberately scoped to networks 9PSB genuinely does not carry, NOT used as a general
       * second attempt. The customer's price comes from whichever catalogue answered, and quietly
       * substituting VTpass's MTN list would mean the displayed price and the vending provider
       * disagreed — the exact mismatch the price guard in vtpass-bills.ts exists to prevent. This
       * fills a gap; it does not compete.
       */
      if (isVtpassOnlyNetwork(named)) {
        const vtplans = await vtpassDataPlans(named).catch((e: any) => {
          console.warn(`[DataPlans] VTpass fallback failed for ${named}: ${e?.message}`);
          return [] as NormalisedDataPlan[];
        });
        if (vtplans.length) {
          cache.set(cacheKey, { plans: vtplans, fetchedAt: Date.now() });
          return { ...base, available: true, network, plans: vtplans, buckets: bucketsFor(vtplans) };
        }
      }

      return {
        ...base,
        available: false,
        reason: unsupportedNetwork
          ? `We do not sell data bundles for ${named} yet.`
          /*
           * PulsePay's own voice. Was "Our telecoms partner returned no data bundles for this
           * number" — which names a supplier the customer has no relationship with and makes us
           * the messenger. Who we buy from is our concern, not theirs.
           */
          : "We could not load data bundles for this number just now. Please try again shortly.",
        network,
        plans: [],
        buckets: [],
      };
    }

    cache.set(cacheKey, { plans, fetchedAt: Date.now() });
    return { ...base, available: true, network, plans, buckets: bucketsFor(plans) };
  } catch (err: any) {
    recordProviderFailure("psb-vas", "getDataPlans", err);

    /*
     * ── THIS BRANCH USED TO BE THE END OF MOBILE DATA ──────────────────────
     *
     * "Data plans unavailable" on every network, for everybody, whenever 9PSB's catalogue call
     * threw — which is exactly what was happening in production while VTpass sat there configured,
     * healthy and already vending, holding 26 Airtel bundles, 37 MTN, 79 Glo and 18 9mobile.
     *
     * Every other bill product walks a provider chain. The data CATALOGUE did not: it was hardwired
     * to one provider, so one provider's outage was a total outage of the highest-volume product on
     * the platform. The empty-list branch above had a fallback; the error branch had none, which is
     * the difference between "9PSB says there is nothing" and "9PSB did not answer".
     *
     * The plan ids come back TAGGED (`vt:626`). That is not cosmetic — see the long note in
     * vtpassDataPlans.ts. 9PSB sells all four MNOs, so without the tag the vend would go to 9PSB
     * first with a VTpass variation code, be rejected, and be refunded TERMINALLY, because
     * `canFallBack` is exactly `unconfigured`. Every purchase would debit and refund. The tag makes
     * 9PSB report `unconfigured` without attempting anything, so the chain reaches VTpass.
     */
    const fallbackNetwork = networkForFallback(network, phone);
    if (fallbackNetwork) {
      const vtplans = await vtpassMnoDataPlans(fallbackNetwork).catch((e: any) => {
        console.warn(`[DataPlans] VTpass MNO fallback failed for ${fallbackNetwork}: ${e?.message}`);
        return [] as NormalisedDataPlan[];
      });
      if (vtplans.length) {
        console.warn(
          `[DataPlans] 9PSB could not supply a catalogue for ${fallbackNetwork} ` +
            `(${err?.message ?? "unknown error"}) — serving ${vtplans.length} VTpass bundle(s) instead.`,
        );
        /*
         * Cached under the same key as a primary answer, deliberately.
         *
         * These are real, vendable bundles at VTpass's own prices, and a customer who is shown one
         * should be able to buy it. If the cache expires and 9PSB has recovered, the tagged id is
         * simply not in 9PSB's catalogue, so `resolveDataPlan` refuses the purchase with "that plan
         * is no longer available" — before any money moves. The stale case fails safe, so there is
         * nothing to be gained from a shorter TTL and a second cache shape to maintain.
         */
        cache.set(cacheKey, { plans: vtplans, fetchedAt: Date.now() });
        return {
          ...base,
          available: true,
          network: network ?? fallbackNetwork,
          plans: vtplans,
          buckets: bucketsFor(vtplans),
        };
      }
    }

    return {
      ...base,
      available: false,
      reason: "We could not load data bundles just now. Please try again shortly.",
      network,
      plans: [],
      buckets: [],
    };
  }
}

/**
 * Which network to ask VTpass about when 9PSB could not tell us.
 *
 * 9PSB's MSISDN lookup is AUTHORITATIVE and is preferred whenever it answered, because Nigeria has
 * full number portability: a 0803 line may well be on Airtel, and only a lookup knows.
 *
 * Prefix detection is the last resort, used only when the provider that normally answers is the
 * provider that is down — which is precisely the case this fallback exists for, so refusing to guess
 * would leave the fallback unreachable exactly when it is needed. The cost of a wrong guess is
 * bounded and already handled: VTpass rejects a bundle for the wrong network and the existing chain
 * refunds. The cost of not guessing is that the customer can buy nothing at all.
 *
 * Returns null for a network VTpass is the only source for. Smile and Spectranet are served by the
 * untagged path above and must not be routed through the tagged MNO fallback.
 */
/**
 * 9PSB's authoritative MSISDN → network lookup, or null.
 *
 * Never throws. Not fatal on its own: the plans call also keys on the phone number, and the name is
 * used for the cache key, for display, and for choosing which VTpass service to ask.
 */
async function networkNameFor(phone: string): Promise<string | null> {
  if (!psbVas.psbVasEnabled) return null;
  try {
    return await psbVas.getPhoneNetwork(phone);
  } catch {
    return null;
  }
}

function networkForFallback(network: string | null, phone: string): string | null {
  const named = typeof network === "string" ? network.trim() : "";
  if (named) return isVtpassOnlyNetwork(named) ? null : named;

  const detected = detectNetwork(phone);
  if (!detected) return null;
  console.warn(
    `[DataPlans] 9PSB could not name the network for this line either — falling back to the ` +
      `dialling prefix, which reads ${detected}. A ported number will be refused by VTpass and ` +
      `refunded rather than mis-vended.`,
  );
  return detected;
}

/**
 * Resolve one plan for a purchase, authoritatively.
 *
 * This is the security-relevant half of the module. `POST /api/data/topup` took the
 * price from the request body, so the plan the customer selected and the amount
 * they were debited were two independent client-supplied values. Now the amount is
 * looked up from the provider's catalogue for that number, and a `planId` that is
 * not in it is refused rather than forwarded.
 *
 * Returns null when the plan is not offered for this number, which the caller must
 * treat as a rejection — never as "use the amount they sent".
 */
export async function resolveDataPlan(
  phone: string,
  planId: string,
): Promise<{ plan: NormalisedDataPlan } | { error: string }> {
  const catalogue = await getDataPlanCatalogue(phone);
  if (!catalogue.available) {
    return { error: catalogue.reason ?? "Data bundles are unavailable right now." };
  }
  const plan = catalogue.plans.find((p) => p.planId === planId);
  if (!plan) {
    return {
      error:
        "That data plan is no longer available for this number. Please choose a plan from the current list.",
    };
  }
  return { plan };
}
