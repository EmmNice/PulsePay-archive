/**
 * VTpass's OWN biller catalogue — packages, prices and customer verification.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this exists rather than reusing `billerCatalogue.ts`
 *
 * `billerCatalogue.ts` is fed exclusively by `psbVas.getBillerFields`. Until now that was fine,
 * because 9PSB was the only provider that served electricity and cable. It is not fine once VTpass
 * can serve them: the two providers publish DIFFERENT catalogues — different biller identifiers,
 * different package codes, and prices that are each provider's own view of a bouquet's cost.
 *
 * Pricing a purchase from 9PSB's catalogue and then vending it at VTpass would mean charging a
 * customer one figure and buying them a package worth another. So VTpass gets its own catalogue,
 * read from its own `/api/service-variations`, and `resolveVtpassPackage` is what the adapter
 * checks a debited amount against before it vends. That check is the whole point of this file.
 *
 * ## Caching
 *
 * In-memory with a TTL, and invalidated on demand — VTpass sends a "variation codes update"
 * callback, which `webhooks/vtpassCallback.ts` turns into `invalidateVtpassCatalogue()`. Deliberately
 * NOT persisted to `bank_controls` the way the 9PSB catalogue is: this cache exists to avoid a
 * network call on a screen render, not to survive a restart, and a stale price is the one thing it
 * must not serve. A cold process fetching fresh is the safe default.
 */

import {
  serviceVariations,
  vtpassConfigured,
  type VtpassVariation,
} from "../vtpass.js";
import { paymentConfig } from "../payment/config/PaymentConfig.js";

/** The bill kinds VTpass serves for PulsePay. */
export type VtpassKind = "airtime" | "data" | "electricity" | "cable" | "broadband";

/**
 * PulsePay's biller key → VTpass `serviceID`.
 *
 * Hardcoded because these are VTpass's own stable, documented service identifiers, and because a
 * fallback provider that only works after somebody fills in a mapping table is a fallback that
 * does nothing on the day it is first needed. The admin product map (`bills_product_map_vtpass`)
 * still overrides every entry here, so an operator can correct or extend it without a deploy.
 *
 * Keys are normalised (lowercase, non-alphanumerics collapsed) before lookup, so
 * "Ikeja Electric", "ikeja-electric" and "IKEJA_ELECTRIC" all resolve.
 */
export const VTPASS_SERVICE_IDS: Readonly<Record<VtpassKind, Readonly<Record<string, string>>>> = {
  airtime: {
    mtn: "mtn",
    airtel: "airtel",
    glo: "glo",
    // VTpass still calls 9mobile by its former name.
    "9mobile": "etisalat",
    etisalat: "etisalat",
  },
  data: {
    mtn: "mtn-data",
    airtel: "airtel-data",
    glo: "glo-data",
    "9mobile": "etisalat-data",
    etisalat: "etisalat-data",
    smile: "smile-direct",
    spectranet: "spectranet",
  },
  /*
   * ── KEYED ON THE DISCO IDS THIS PLATFORM ACTUALLY SENDS ────────────────────
   *
   * This table was written in VTpass's vocabulary and looked up with PulsePay's, so it matched
   * NOTHING and electricity could not be vended by VTpass at all.
   *
   * The route builds `productKey` as `${input.disco}:${input.type}` (routes.ts:2263) where `disco`
   * is one of the eight shared ids — `IKEJA`, `EKO`, `AEDC`, `PHED`, `KANO`, `ENUGU`, `IBEDC`,
   * `BEDC` (lib/nigeria/src/discos.ts). `normaliseBillerKey("IKEJA")` is `"ikeja"`, and the only
   * keys here were `ikejaelectric`, `ekoelectric`, … — so `serviceIdFor` returned null for every
   * disco, every time. That null becomes `unconfigured`, which `bills.deliverBill` turns into a
   * refund plus a 502 WITHOUT ANY HTTP CALL BEING MADE. Reported exactly as it behaves:
   *
   *   "VTpass electricity and cable is not paying, they are just refunding me. The loading happens
   *    quick, I don't think the API is being called."
   *
   * The docblock above and the `VtpassProductMap.electricity` example both said the key would be
   * `ikeja-electric:prepaid`, which is what made this look right in review. Nothing ever sent that.
   *
   * Both vocabularies are accepted now — the disco ids because they are what arrives, and the
   * VTpass names as aliases because they are what the serviceID values are, so a future caller
   * passing either resolves. `vtpassDiscoParity.test.ts` asserts every shared disco id resolves,
   * which is the part that stops this class of mistake returning: the table can no longer be keyed
   * on a vocabulary nothing uses without a test failing.
   */
  electricity: {
    // The eight ids the apps and the route enum actually use.
    ikeja: "ikeja-electric",
    eko: "eko-electric",
    aedc: "abuja-electric",
    phed: "portharcourt-electric",
    kano: "kano-electric",
    enugu: "enugu-electric",
    ibedc: "ibadan-electric",
    bedc: "benin-electric",

    // Aliases: VTpass's own service names, normalised. Harmless, and they make a productKey built
    // from a VTpass id — or from a disco's display name — resolve too.
    ikejaelectric: "ikeja-electric",
    ekoelectric: "eko-electric",
    kanoelectric: "kano-electric",
    portharcourtelectric: "portharcourt-electric",
    joselectric: "jos-electric",
    ibadanelectric: "ibadan-electric",
    kadunaelectric: "kaduna-electric",
    abujaelectric: "abuja-electric",
    enuguelectric: "enugu-electric",
    beninelectric: "benin-electric",
    abaelectric: "aba-electric",
    yolaelectric: "yola-electric",
  },
  cable: {
    dstv: "dstv",
    gotv: "gotv",
    startimes: "startimes",
    showmax: "showmax",
  },
  broadband: {
    smile: "smile-direct",
    spectranet: "spectranet",
  },
};

/** Normalise a biller key for lookup: lowercase, strip everything but letters and digits. */
export function normaliseBillerKey(raw: string): string {
  return String(raw ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Resolve PulsePay's biller key to a VTpass `serviceID`.
 *
 * `productKey` arrives as `${provider}:${type}` for electricity and cable (e.g.
 * `ikeja-electric:prepaid`, `dstv:compact`), or a bare network for airtime. Only the provider half
 * names the service; the type half selects a variation, handled separately.
 */
export function serviceIdFor(kind: VtpassKind, productKey: string): string | null {
  const billerHalf = String(productKey ?? "").split(":")[0] ?? "";
  const key = normaliseBillerKey(billerHalf);
  return VTPASS_SERVICE_IDS[kind]?.[key] ?? null;
}

// ── Cache ────────────────────────────────────────────────────────────────────

const TTL_MS = Number.parseInt(process.env.VTPASS_CATALOGUE_TTL_MS ?? "21600000", 10); // 6h

interface CacheEntry {
  fetchedAt: number;
  variations: VtpassVariation[];
}
const cache = new Map<string, CacheEntry>();

/**
 * Drop every cached variation list.
 *
 * Called by the VTpass callback on a "variation codes update" notification. Dropping the whole map
 * rather than one service is deliberate: their notification does not reliably say WHICH service
 * changed, and a catalogue is cheap to refetch while a stale price is not cheap at all.
 */
export function invalidateVtpassCatalogue(): void {
  const had = cache.size;
  cache.clear();
  if (had) console.log(`[VtpassCatalogue] invalidated ${had} cached service variation list(s)`);
}

/** Exported for tests, so cache state cannot leak between them. */
export const vtpassCatalogueSize = () => cache.size;

/**
 * VTpass's variations for one service, cached.
 *
 * Returns `[]` rather than throwing when VTpass is unreachable or unconfigured. Every caller here
 * treats an empty catalogue as "cannot price this", which resolves to `unconfigured` and lets the
 * provider chain move on — the same fail-safe shape the rest of the integration uses.
 */
export async function getVtpassVariations(serviceID: string): Promise<VtpassVariation[]> {
  if (!vtpassConfigured()) return [];
  const hit = cache.get(serviceID);
  if (hit && Date.now() - hit.fetchedAt < TTL_MS) return hit.variations;
  try {
    const variations = await serviceVariations(serviceID);
    // Only cache a NON-empty answer. Caching an empty list would turn one failed fetch into six
    // hours of "this product does not exist".
    if (variations.length) cache.set(serviceID, { fetchedAt: Date.now(), variations });
    return variations;
  } catch (err: any) {
    console.warn(`[VtpassCatalogue] could not load variations for ${serviceID}: ${err?.message}`);
    return hit?.variations ?? [];
  }
}

// ── Package resolution and the price check ───────────────────────────────────

export interface VtpassPackage {
  serviceID: string;
  variationCode: string;
  name: string;
  /** VTpass's own price for this package, in naira — PulsePay's COST. Only meaningful if `priceKnown`. */
  amount: number;
  fixedPrice: boolean;
  /**
   * True when `amount` came from VTpass's catalogue; false when it is an echo of the caller's figure
   * because a mapped code was not in the catalogue we could read. See where it is set.
   */
  priceKnown: boolean;
}

/**
 * How far a debited amount may differ from VTpass's own price and still be vended.
 *
 * Not zero, because the two providers' catalogues round differently and a bouquet listed at
 * `7900.00` here can be `7900` there. Not generous either: this is the guard that stops a customer
 * being charged for one package and given another, so it is tight enough that a genuine price
 * difference trips it.
 */
const PRICE_TOLERANCE_NGN = Number.parseFloat(process.env.VTPASS_PRICE_TOLERANCE_NGN ?? "1");

/**
 * Find the VTpass package a PulsePay product key refers to, by price.
 *
 * ## Why matching is by PRICE and not by name
 *
 * PulsePay's product keys (`dstv:compact`) and 9PSB's package ids have no relationship to a VTpass
 * `variation_code` (`dstv79`). Matching on the human name would mean string-matching "DStv Compact
 * N7900" against "compact" — which also matches "Compact Plus", i.e. a ₦12,400 bouquet sold for
 * ₦7,900. So the authoritative signal is the amount the customer was actually debited, and the
 * admin product map is the way to pin an exact code when a price is ambiguous.
 *
 * Returns null when nothing matches within tolerance, which the adapter turns into `unconfigured`
 * so the chain falls through rather than vending a package the customer did not buy.
 */
export function matchVariationByAmount(
  variations: VtpassVariation[],
  amount: number,
): VtpassVariation | null {
  let best: VtpassVariation | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const v of variations) {
    const price = Number.parseFloat(String(v.variation_amount));
    if (!Number.isFinite(price)) continue;
    const delta = Math.abs(price - amount);
    if (delta <= PRICE_TOLERANCE_NGN && delta < bestDelta) {
      best = v;
      bestDelta = delta;
    }
  }
  return best;
}

/**
 * Resolve a package for a variation-priced kind (cable, broadband, and data when mapped by price).
 *
 * Order of authority:
 *   1. an explicit admin mapping (`serviceID:variation_code`) — an operator's decision wins;
 *   2. VTpass's own catalogue, matched on the debited amount.
 */
export async function resolveVtpassPackage(input: {
  kind: VtpassKind;
  productKey: string;
  amount: number;
  mappedValue?: string | null;
}): Promise<VtpassPackage | null> {
  const mapped = (input.mappedValue ?? "").trim();
  if (mapped) {
    const [svc, ...rest] = mapped.split(":");
    const variationCode = rest.join(":").trim();
    if (svc?.trim() && variationCode) {
      const variations = await getVtpassVariations(svc.trim());
      const found = variations.find((v) => v.variation_code === variationCode);
      /*
       * An explicitly mapped code is honoured even if it is not in the catalogue we just fetched —
       * an operator may have mapped a package VTpass has not listed yet, and refusing it would make
       * the mapping table useless at exactly the moment it is needed. The price is taken from the
       * catalogue when available so the amount check below still applies.
       */
      return {
        serviceID: svc.trim(),
        variationCode,
        name: found?.name ?? variationCode,
        amount: found ? Number.parseFloat(String(found.variation_amount)) : input.amount,
        fixedPrice: (found?.fixedPrice ?? "Yes").toLowerCase() === "yes",
        /*
         * Whether `amount` is VTpass's OWN figure or merely an echo of what we collected.
         *
         * When a mapped code is absent from the fetched catalogue there is no price to read, so
         * `amount` falls back to the caller's — which would make any cost comparison compare a number
         * against itself and pass vacuously. The caller needs to know that, because "we could not
         * establish what this costs" is not the same as "it costs what we charged", and only one of
         * them is safe to vend on.
         */
        priceKnown: Boolean(found),
      };
    }
    console.error(
      `[VtpassCatalogue] mapping "${mapped}" for ${input.kind}/${input.productKey} is not ` +
        `"serviceID:variation_code" — ignoring it and falling back to the catalogue.`,
    );
  }

  const serviceID = serviceIdFor(input.kind, input.productKey);
  if (!serviceID) return null;

  const variations = await getVtpassVariations(serviceID);
  if (!variations.length) return null;

  const match = matchVariationByAmount(variations, input.amount);
  if (!match) {
    console.warn(
      `[VtpassCatalogue] no ${serviceID} package priced at ₦${input.amount} ` +
        `(±₦${PRICE_TOLERANCE_NGN}) — refusing to substitute a different bouquet. ` +
        `Map ${input.kind}/${input.productKey} explicitly if this is intentional.`,
    );
    return null;
  }
  return {
    serviceID,
    variationCode: match.variation_code,
    name: match.name,
    amount: Number.parseFloat(String(match.variation_amount)),
    fixedPrice: String(match.fixedPrice ?? "Yes").toLowerCase() === "yes",
    // Read straight from their catalogue, so the cost comparison is meaningful.
    priceKnown: true,
  };
}

/**
 * Does the package we are about to buy cost what the customer was charged?
 *
 * The last line of defence against a cross-provider price drift. PulsePay prices a bill BEFORE the
 * chain picks a provider — deliberately, so the customer's debit does not depend on availability —
 * which means the amount debited came from the PRIMARY provider's catalogue. If VTpass prices the
 * same bouquet differently, vending it anyway would give the customer a package worth more or less
 * than they paid, and no later reconciliation could untangle it.
 */
export function priceMatches(debited: number, packagePrice: number): boolean {
  if (!Number.isFinite(packagePrice) || packagePrice <= 0) return false;
  return Math.abs(debited - packagePrice) <= PRICE_TOLERANCE_NGN;
}

/**
 * Did we collect at least what this package is going to cost us?
 *
 * ## Why this exists alongside `priceMatches`
 *
 * `priceMatches` answers a question about IDENTITY: when nothing tells us WHICH bouquet the
 * customer chose, the price is the only signal available, so a package that costs a different
 * amount is presumed to be a different package and is refused.
 *
 * That is the right rule only while price is doing the identifying. Once an operator has mapped
 * "our DStv Compact" to a specific VTpass `variation_code` — through the bill catalogue or the
 * product map — identity is already settled, and insisting the two providers ALSO agree on the
 * price blocks a vend we know to be the correct product. The two catalogues genuinely disagree
 * (measured 2026-09-07: 9PSB prices DStv Compact at ₦19,000, VTpass at ₦7,900), so that
 * insistence made cable unbuyable through the fallback.
 *
 * For a curated product the question that actually protects PulsePay is not "do the prices match"
 * but "does what we collected cover what we are about to spend". That is this function.
 *
 *   collected ₦19,000, costs ₦7,900  → covered. Vend: the customer gets the bouquet they chose.
 *   collected ₦7,900,  costs ₦19,000 → NOT covered. Refused: vending would drain our float by
 *                                      ₦11,100 on every purchase, which is the loss this guards.
 *
 * The tolerance is reused so a rounding difference of a naira is not treated as a shortfall.
 */
export function coversCost(collected: number, packagePrice: number): boolean {
  if (!Number.isFinite(packagePrice) || packagePrice <= 0) return false;
  return collected + PRICE_TOLERANCE_NGN >= packagePrice;
}

export const vtpassPriceToleranceNgn = () => PRICE_TOLERANCE_NGN;

// ── Customer verification (meter / smartcard) ────────────────────────────────

/**
 * The same four outcomes `psb.verifyBillerCustomer` returns, so the two are interchangeable behind
 * `bills.verifyBillerCustomer` and the client needs no new vocabulary.
 *
 * `not_required` rather than `unsupported` for a kind that has no lookup — the client treats it as
 * silence, not as a warning that a valid meter is wrong.
 */
export type VtpassVerifyOutcome = "ok" | "not_found" | "not_required" | "unavailable";

export interface VtpassVerifyResult {
  outcome: VtpassVerifyOutcome;
  customerName?: string;
  address?: string;
  /** TV only: what VTpass says it costs to renew the CURRENT bouquet. */
  renewalAmount?: number;
  currentPackage?: string;
  dueDate?: string;
  minimumAmount?: number;
}

/**
 * `POST /api/merchant-verify` — confirm a meter or smartcard before money moves.
 *
 * Never throws. An unreachable provider answers `unavailable`, which the client shows as "we could
 * not check" rather than "this meter is wrong" — the distinction matters because a customer told
 * their correct meter number is invalid will simply give up.
 */
export async function verifyVtpassCustomer(input: {
  kind: VtpassKind;
  productKey: string;
  customerId: string;
}): Promise<VtpassVerifyResult> {
  // Airtime and data have nothing to verify: the phone number IS the destination.
  if (input.kind === "airtime" || input.kind === "data") return { outcome: "not_required" };
  if (!vtpassConfigured()) return { outcome: "not_required" };

  const serviceID = serviceIdFor(input.kind, input.productKey);
  if (!serviceID) return { outcome: "not_required" };

  // `type` is required for electricity so VTpass knows which meter register to read.
  const meterType = String(input.productKey).split(":")[1]?.trim().toLowerCase();

  try {
    const { merchantVerify } = await import("../vtpass.js");
    const reply = await merchantVerify({
      serviceID,
      billersCode: input.customerId,
      ...(input.kind === "electricity" && meterType ? { type: meterType } : {}),
    });
    const content = (reply.envelope as any)?.content;
    const code = reply.code;

    if (code !== "000" || !content || typeof content !== "object") {
      /*
       * VTpass answers `000` with an error object inside `content` for an unknown meter, so a
       * non-000 code here is an INFRASTRUCTURE problem, not a verdict on the customer's number.
       */
      return { outcome: "unavailable" };
    }
    const name = content.Customer_Name ?? content.customer_name ?? content.Customer_name;
    if (!name || String(name).trim() === "") {
      // Verified, and the answer is "no such customer".
      return { outcome: "not_found" };
    }
    const num = (v: unknown): number | undefined => {
      const n = Number.parseFloat(String(v ?? ""));
      return Number.isFinite(n) ? n : undefined;
    };
    return {
      outcome: "ok",
      customerName: String(name).trim(),
      address: content.Address ? String(content.Address) : undefined,
      renewalAmount: num(content.Renewal_Amount),
      currentPackage: content.Current_Bouquet ? String(content.Current_Bouquet) : undefined,
      dueDate: content.Due_Date ? String(content.Due_Date) : undefined,
      minimumAmount: num(content.Min_Purchase_Amount ?? content.Minimum_Amount),
    };
  } catch (err: any) {
    console.warn(`[VtpassCatalogue] merchant-verify failed for ${serviceID}: ${err?.message}`);
    return { outcome: "unavailable" };
  }
}

/**
 * Which kinds can VTpass actually serve right now?
 *
 * Used by the provider-aware catalogue and verification seams so they ask the provider that will
 * really handle the purchase, rather than assuming 9PSB.
 */
export function vtpassServes(kind: string): kind is VtpassKind {
  return (
    vtpassConfigured() &&
    (kind === "airtime" || kind === "data" || kind === "electricity" || kind === "cable" || kind === "broadband")
  );
}

/** For the diagnostic route: is the catalogue warm, and against which host? */
export function vtpassCatalogueStatus() {
  return {
    cachedServices: [...cache.keys()],
    ttlMs: TTL_MS,
    priceToleranceNgn: PRICE_TOLERANCE_NGN,
    mode: paymentConfig.vtpass.isLive ? "live" : "sandbox",
  };
}
