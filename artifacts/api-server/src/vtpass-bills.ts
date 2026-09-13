/**
 * VTpass bills orchestrator — airtime and data only.
 * ─────────────────────────────────────────────────────────────────────────────
 * Role: FALLBACK bill provider, behind 9PSB VAS and ahead of Flutterwave (see
 * `DEFAULTS.bills` in ProviderCapabilities.ts).
 *
 * Implements the same money-safety contract as psb-bills.ts and flutterwave-bills.ts so it is a
 * drop-in behind the same `deliverBill()` call site:
 *   - The caller ALWAYS debits the wallet first, then calls deliverBill().
 *   - On a CONFIRMED provider failure, refund the wallet and mark the debit `refunded`.
 *   - On an UNCERTAIN outcome, NEVER refund — mark `processing` and let the reconciler finish.
 *     Never both deliver AND refund.
 *   - Refund credits reuse the deterministic `REFUND-<txId>` reference, so they stay exactly-once
 *     no matter which provider handled the vend.
 *
 * ══ WHERE THIS PROVIDER IS GENUINELY DIFFERENT ══════════════════════════════
 *
 * The other two mint their reference as a pure function of `(kind, transactionId)`, so any code
 * at any later time can recompute it. VTpass forbids that: `request_id` must begin with today's
 * date in Africa/Lagos, and code `085` rejects a stale one. Two consequences drive this file's
 * whole shape.
 *
 * ── 1. THE REFERENCE IS WRITTEN BEFORE THE CALL, NOT AFTER ───────────────────
 *
 * psb-bills stamps its reference onto the ledger row only once it knows the outcome
 * (`markTx(txId, "processing", reference)`). It can afford to: if the process dies mid-vend, the
 * reconciler recomputes the same reference from the row and requeries.
 *
 * Do that here and a crash between `pay()` and the stamp loses the request id forever. The
 * customer is debited, VTpass may well have vended, and there is no string left with which to
 * ask. So the reference is claimed FIRST, in its own committed write, and only then is the HTTP
 * call made. A crash after the claim leaves a requeryable row; a crash before it leaves a row no
 * provider ever touched.
 *
 * ── 2. THE CLAIM IS ALSO THE DUPLICATE-PURCHASE GUARD ────────────────────────
 *
 * The claim is conditional on `bill_provider IS NULL`, so exactly one attempt can ever own a
 * transaction. If a second `deliverBill` arrives for the same row — a retry that slipped past the
 * idempotency window, a concurrent worker — the claim fails, and this module REQUERIES the
 * reference already stored instead of paying again. That matters more here than anywhere else in
 * the pipeline: VTpass deduplicates on `request_id`, so paying again under a freshly minted id is
 * not a retry, it is a second purchase.
 *
 * The mirror of that is `releaseClaim`: when VTpass rejects the request outright (bad credentials,
 * empty prepaid wallet, product not whitelisted) nothing was vended, so the claim is undone and
 * the row is handed back to the chain clean. Without that, a rejected VTpass attempt would leave a
 * reference the reconciler requeried forever against a request VTpass had never accepted.
 *
 * ── SCOPE: AIRTIME AND DATA ONLY, DELIBERATELY ───────────────────────────────
 *
 * VTpass also sells electricity, cable, education and insurance. This module answers
 * `unconfigured` for anything but airtime and data, so the chain falls straight through to
 * Flutterwave. Cable and electricity are excluded because `billerCatalogue.ts` and
 * `verifyBillerCustomer` call 9PSB directly rather than through the provider chain — a
 * VTpass-served cable purchase would still be PRICED from 9PSB's catalogue. Education and
 * insurance have no `BillKind` and are outside PulsePay's product scope.
 */

import { db } from "./db.js";
import { bankControls, transactions } from "@workspace/db";
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { storage } from "./storage.js";
import { recordProviderCost } from "./billProviderCost.js";
import { isDuplicateRefund } from "./refundGuard.js";
import {
  costOf,
  isVtpassRequestId,
  isVtpassTimeout,
  pay,
  purchasedTokenOf,
  requery,
  vtpassCodeOf,
  vtpassConfigured,
  vtpassRequestId,
  vtpassSandboxMode,
  type VtpassBillKind,
  type VtpassReply,
} from "./vtpass.js";
import {
  coversCost,
  priceMatches,
  resolveVtpassPackage,
  serviceIdFor,
  vtpassPriceToleranceNgn,
} from "./billers/vtpassCatalogue.js";
import { isVtpassOnlyNetwork } from "./billers/vtpassDataPlans.js";
import { stripVtpassPlanTag } from "./billers/vtpassPlanTag.js";
import { RECONCILIATION_REQUIRED } from "./migrate_reconciliation.js";
import { describeBackoff, isRequeryDue } from "./bills/requeryBackoff.js";
import { claimBillRefund, markBillRefunded } from "./bills/outcomeRecord.js";

/** The value written to `transactions.bill_provider`. Must match the `ProviderName`. */
export const VTPASS_PROVIDER = "vtpass";

const PRODUCT_MAP_KEY = "bills_product_map_vtpass";

export type BillKind = "airtime" | "data" | "electricity" | "cable";

/**
 * Every kind this provider serves.
 *
 * All four of PulsePay's bill kinds. Broadband (Smile, Spectranet) is served through the `data`
 * kind rather than a new one: it IS a data bundle, and `BillKind` is threaded through control keys,
 * permission flags, fraud scopes, fee kinds, transaction types and both client apps, so adding a
 * fifth value would be a far larger change than the feature warrants. `dataPlans.ts` already records
 * that Smile fails today because 9PSB does not sell it — 9PSB answers `unconfigured` for those
 * networks and the chain now falls through to here, which is exactly what the chain is for.
 */
const SERVED_KINDS: readonly BillKind[] = ["airtime", "data", "electricity", "cable"];

/**
 * Which kinds need a customer lookup before money moves, and are priced from a catalogue.
 *
 * These are the ones where VTpass's catalogue must be consulted rather than 9PSB's — the coupling
 * that kept electricity and cable out of scope until now.
 */
const CATALOGUE_KINDS: readonly BillKind[] = ["electricity", "cable"];

export interface DeliverBillOpts {
  kind: BillKind;
  transactionId: number;
  productKey: string;
  customerId: string;
  amount: number;
  walletId: number;
  refundAmount: number;
  refundNote: string;
  needsValidation: boolean;
  itemId?: string;
  /** Expected provider cost. See the canonical copy in psb-bills.ts. VTpass reports its own cost in
   *  the vend reply, so this is only a fallback for the reconciler path. */
  providerCost?: number;
  emailAddress?: string;
  phoneNumber?: string;
  /** Who is paying. Kept identical to the canonical copy in psb-bills.ts, which documents it. */
  userId?: string;
}

export interface DeliverBillResult {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
}

/** Uniform name consumed by the bills dispatcher. */
export const billProviderEnabled = () => vtpassConfigured();

// ── Product mapping (admin-configurable, stored in bank_controls) ─────────────

/**
 * Our product key → VTpass's identifiers.
 *
 *   airtime: `{ "mtn": "mtn" }`                        — network name → serviceID
 *   data:    `{ "mtn:1001": "mtn-data:mtn-10mb-100" }` — our `network:productId` →
 *                                                        `serviceID:variation_code`
 *
 * Data cannot have a default. PulsePay's data `productId` comes live from 9PSB's catalogue at
 * purchase time and has no relationship to a VTpass `variation_code`, so an unmapped plan must
 * report `unconfigured` and let the chain move on. Guessing a variation code would buy the
 * customer a bundle they did not choose.
 */
export type VtpassProductMap = {
  airtime?: Record<string, string>;
  data?: Record<string, string>;
  /** `{ "dstv:compact": "dstv:dstv79" }` — pins an exact bouquet when a price is ambiguous. */
  cable?: Record<string, string>;
  /**
   * `{ "IKEJA:prepaid": "ikeja-electric" }`, or `{ "IKEJA": "ikeja-electric" }` to cover both
   * registers — only overrides the serviceID. Electricity has no package to pin: the customer
   * chooses the amount and the variation is just the meter register.
   *
   * The key is the `productKey` the ROUTE builds, which is `${disco}:${type}` using the shared disco
   * ids. The example here used to read `ikeja-electric:prepaid`, which nothing has ever sent — the
   * same wrong-vocabulary mistake that made the built-in table match nothing.
   */
  electricity?: Record<string, string>;
};

/**
 * Airtime service IDs, which ARE safe to default.
 *
 * VTpass's four airtime service IDs are stable, publicly documented and unambiguous, and airtime
 * has no variations — the only decision is which network. Requiring an admin to map
 * `mtn → mtn` before the fallback works would mean the fallback silently does nothing on the day
 * it is first needed. The map still overrides these.
 */
const DEFAULT_AIRTIME_SERVICE_IDS: Readonly<Record<string, string>> = {
  mtn: "mtn",
  airtel: "airtel",
  glo: "glo",
  // VTpass still calls 9mobile by its former name.
  "9mobile": "etisalat",
  "9 mobile": "etisalat",
  etisalat: "etisalat",
};

const normaliseKey = (s: string) => s.trim().toLowerCase();

/**
 * An operator-supplied electricity serviceID, if one covers this product.
 *
 * Looks for the full `productKey` first — `{"IKEJA:prepaid": "ikeja-electric"}` — then the biller
 * half on its own — `{"IKEJA": "ikeja-electric"}` — so a single entry can cover both registers of a
 * disco without repeating it. Returns null rather than an empty string so a blank value in the map
 * falls through to the built-in table instead of disabling the product.
 */
function electricityServiceIdOverride(
  map: VtpassProductMap,
  productKey: string,
): string | null {
  const table = map.electricity;
  if (!table) return null;

  const full = normaliseKey(productKey);
  const billerHalf = normaliseKey(String(productKey ?? "").split(":")[0] ?? "");

  for (const [rawKey, rawValue] of Object.entries(table)) {
    const key = normaliseKey(rawKey);
    if (key !== full && key !== billerHalf) continue;
    const value = String(rawValue ?? "").trim();
    if (value) return value;
  }
  return null;
}

/**
 * Read the map, distinguishing ABSENT from CORRUPT.
 *
 * Both used to collapse to `{}`, which was fine while every product required a mapping. It stopped
 * being fine once broadband could resolve without one: "no map yet" must still allow a
 * VTpass-supplied bundle through, while "the map is unreadable JSON" must disable the provider
 * entirely — an operator error should not be papered over by a code path that happens not to need
 * the map.
 */
async function readProductMap(): Promise<{ map: VtpassProductMap; readable: boolean }> {
  const [row] = await db
    .select({ value: bankControls.value })
    .from(bankControls)
    .where(eq(bankControls.key, PRODUCT_MAP_KEY));
  if (!row?.value) return { map: {}, readable: true };
  try {
    return { map: JSON.parse(row.value) as VtpassProductMap, readable: true };
  } catch (err: any) {
    console.error(
      `[VtpassBillsConfig] CRITICAL: ${PRODUCT_MAP_KEY} is not valid JSON — VTpass bill delivery ` +
        `is DISABLED until fixed. ${err?.message}`,
    );
    return { map: {}, readable: false };
  }
}

export async function getProductMap(): Promise<VtpassProductMap> {
  return (await readProductMap()).map;
}

export async function setProductMap(map: VtpassProductMap): Promise<void> {
  const value = JSON.stringify(map ?? {});
  JSON.parse(value);
  await db
    .insert(bankControls)
    .values({ key: PRODUCT_MAP_KEY, value })
    .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
}

export interface ResolvedProduct {
  serviceID: string;
  variationCode?: string;
  /** TV only: whether this is a bouquet change or a renewal of the current one. */
  subscriptionType?: "change" | "renew";
  /** What VTpass says this package costs, when it comes from a catalogue. */
  catalogueAmount?: number;
}

/**
 * The request body for one vend, per kind.
 *
 * Kept as a pure function so every product's exact payload can be asserted without a network. The
 * four shapes genuinely differ, and getting one wrong is a silent mis-vend rather than an error:
 *
 *   airtime      amount + phone. No `billersCode` — the phone IS the destination.
 *   data         `billersCode` (the MSISDN or broadband account) + `variation_code`. NO amount:
 *                the variation fixes the price and VTpass ignores anything sent alongside it.
 *   electricity  `billersCode` (meter) + `variation_code` (prepaid|postpaid) + amount. The amount is
 *                MANDATORY here and free-form — this is why the transport layer no longer decides
 *                whether to send one.
 *   cable        `billersCode` (smartcard) + `subscription_type`, plus `variation_code` for a
 *                bouquet CHANGE, or an amount for a RENEWAL (VTpass's own `Renewal_Amount`, which
 *                may be discounted below the list price).
 */
export function buildPayInput(
  kind: VtpassBillKind | BillKind,
  requestId: string,
  product: ResolvedProduct,
  opts: Pick<DeliverBillOpts, "customerId" | "amount" | "phoneNumber">,
): Parameters<typeof pay>[0] {
  const phone = opts.phoneNumber?.trim() || opts.customerId;
  const base = { requestId, serviceID: product.serviceID, phone };

  switch (kind) {
    case "airtime":
      return { ...base, amount: opts.amount };

    case "data":
      return { ...base, billersCode: opts.customerId, variationCode: product.variationCode };

    case "electricity":
      return {
        ...base,
        billersCode: opts.customerId,
        // The meter register, not a price. Defaults to prepaid, which is the overwhelming majority
        // of Nigerian meters and what the customer-facing screens default to.
        variationCode: product.variationCode ?? "prepaid",
        amount: opts.amount,
      };

    case "cable":
      return product.subscriptionType === "renew"
        ? {
            ...base,
            billersCode: opts.customerId,
            subscriptionType: "renew",
            // A renewal has no variation code; the amount IS the product.
            amount: opts.amount,
          }
        : {
            ...base,
            billersCode: opts.customerId,
            variationCode: product.variationCode,
            subscriptionType: "change",
          };

    default:
      return { ...base, amount: opts.amount };
  }
}

/**
 * Turn PulsePay's product key into VTpass's identifiers, or null when we cannot.
 *
 * Pure apart from the map read, and exported so the mapping can be asserted without a network.
 */
export function resolveProduct(
  kind: VtpassBillKind,
  productKey: string,
  map: VtpassProductMap,
  /** False when the stored map is unreadable JSON — see `readProductMap`. */
  mapReadable = true,
): ResolvedProduct | null {
  if (kind === "airtime") {
    const key = normaliseKey(productKey);
    const mapped = map.airtime?.[key] ?? map.airtime?.[productKey];
    const serviceID = (mapped ?? DEFAULT_AIRTIME_SERVICE_IDS[key])?.trim();
    return serviceID ? { serviceID } : null;
  }

  // Data: `${network}:${productId}` → `${serviceID}:${variation_code}`.
  const raw = map.data?.[productKey] ?? map.data?.[normaliseKey(productKey)];
  if (!raw || !String(raw).trim()) {
    /*
     * ── NO MAPPING NEEDED WHEN THE PLAN CAME FROM VTPASS ───────────────────
     *
     * For a bundle VTpass itself supplied, the catalogue sets `planId` to the VTpass
     * `variation_code` — so the product key already reads `smile:smile-2gb`, and the network half
     * resolves to a serviceID through `serviceIdFor`. Both halves are therefore already present and
     * an admin mapping would only restate them.
     *
     * This is what makes broadband work on the day it is switched on. Requiring an operator to
     * hand-map every Smile bundle first would ship a feature that is broken until somebody notices,
     * which is the failure mode the whole fallback exists to avoid.
     *
     * It stays safe because a plan is only purchasable if `resolveDataPlan` found it in the
     * catalogue that was actually shown, so the variation code here is one VTpass published for
     * this network — never a string a client invented.
     */
    const [networkHalf, ...variationParts] = productKey.split(":");
    const derivedVariation = variationParts.join(":").trim();
    /*
     * Restricted to the networks VTpass is the ONLY source for — Smile and Spectranet.
     *
     * This was briefly unrestricted, and two existing tests caught why that is wrong. For MTN,
     * Airtel, Glo and 9mobile the catalogue came from 9PSB, so `planId` is a 9PSB productId that
     * means nothing to VTpass; deriving a variation code from it is precisely the "guessing a
     * bundle" those tests forbid, and would send a request we already know is malformed. Only for a
     * VTpass-supplied catalogue is the planId genuinely a VTpass variation code.
     */
    if (!mapReadable) {
      // A corrupt map is an operator error, and papering over it here would defeat the rule that an
      // unreadable map disables this provider rather than being half-guessed at.
      return null;
    }
    /*
     * ── A TAGGED PLAN ID IS PROOF THE CODE IS OURS ─────────────────────────
     *
     * The restriction above is right for BARE plan ids: for the four MNOs the catalogue normally
     * comes from 9PSB, so its `planId` is a 9PSB productId that means nothing here, and deriving a
     * variation code from it would be guessing at a bundle.
     *
     * A `vt:` prefix removes the ambiguity entirely. It is minted only by `vtpassMnoDataPlans` from
     * VTpass's OWN published catalogue, and only on the path where 9PSB's catalogue call failed and
     * VTpass supplied the bundles the customer actually saw. So the remainder is a VTpass variation
     * code by construction — for MTN and Airtel just as much as for Smile — and this is not guessing
     * but reading back a code we published.
     *
     * Checked BEFORE the `isVtpassOnlyNetwork` branch, since a tagged id is the stronger signal and
     * the network half of a tagged key is an MNO the untagged rule would reject.
     */
    const tagged = stripVtpassPlanTag(derivedVariation);
    if (networkHalf && tagged) {
      const taggedService = serviceIdFor("data", networkHalf);
      if (taggedService) return { serviceID: taggedService, variationCode: tagged };
      /*
       * Tagged, but the network half names no VTpass service. Nothing sane to do: falling through to
       * the untagged rule would strip nothing and send a `vt:`-prefixed code as a variation.
       */
      console.error(
        `[VtpassBills] data product "${productKey}" is VTpass-tagged but "${networkHalf}" maps to no ` +
          `VTpass service — treating as unmapped rather than vending a guess.`,
      );
      return null;
    }
    if (networkHalf && derivedVariation && isVtpassOnlyNetwork(networkHalf)) {
      const derivedService = serviceIdFor("data", networkHalf);
      if (derivedService) return { serviceID: derivedService, variationCode: derivedVariation };
    }
    return null;
  }
  const [serviceID, ...rest] = String(raw).trim().split(":");
  const variationCode = rest.join(":").trim();
  /*
   * Both halves are required. A map entry of just `"mtn-data"` would vend SOMETHING at MTN with
   * no plan specified, which is worse than not vending at all — so an incomplete entry is treated
   * as unmapped.
   */
  if (!serviceID?.trim() || !variationCode) {
    console.error(
      `[VtpassBills] data product "${productKey}" maps to "${raw}", which is not ` +
        `"serviceID:variation_code" — treating as unmapped.`,
    );
    return null;
  }
  return { serviceID: serviceID.trim(), variationCode };
}

/**
 * Resolve the product to vend, consulting VTpass's OWN catalogue for the kinds that need it.
 *
 * ══ THE PRICE GUARD ═════════════════════════════════════════════════════════
 *
 * This is the check that made electricity and cable safe to enable.
 *
 * PulsePay prices a bill BEFORE the chain picks a provider — deliberately, so a customer's debit
 * does not vary with which provider happens to be available. That means the amount already taken
 * came from the PRIMARY provider's catalogue (9PSB's). VTpass publishes its own catalogue, with its
 * own package codes and its own prices for the same bouquets.
 *
 * So before vending, the package VTpass would actually sell is priced from VTpass, and compared
 * against what the customer was charged. A mismatch returns `unconfigured` — the vend does not
 * happen here and the chain moves on — because the alternative is charging somebody for a ₦7,900
 * bouquet and buying them a ₦12,400 one, or the reverse. Neither is recoverable afterwards: the
 * decoder has what it has.
 *
 * Airtime and data are exempt. Airtime has no packages at all, and a data bundle is selected by an
 * explicit plan the customer picked, whose code is either mapped or matched on the same amount.
 */
async function resolveProductForKind(
  kind: VtpassBillKind,
  opts: DeliverBillOpts,
): Promise<ResolvedProduct | null> {
  const { map, readable } = await readProductMap();
  // A corrupt map disables the provider outright, for every kind.
  if (!readable) return null;

  if (!CATALOGUE_KINDS.includes(kind as BillKind)) {
    // airtime / data (including broadband) — the existing mapping path.
    return resolveProduct(kind, opts.productKey, map, readable);
  }

  const catalogueKind = kind as "electricity" | "cable";

  /*
   * The operator override, consulted BEFORE the built-in table.
   *
   * `VtpassProductMap.electricity` has been documented as an override since it was introduced and
   * was never actually read — electricity went straight to `serviceIdFor` and nothing else. So when
   * the built-in table turned out to be keyed on a vocabulary nothing sends, there was no way to
   * correct it from `/api/admin/bills/mapping` either: the only fix was a deploy. A documented
   * escape hatch that does not exist is worse than none, because it is the first thing reached for.
   *
   * Matched on the full `productKey` (`IKEJA:prepaid`) and on the biller half alone (`IKEJA`), so an
   * operator can pin one meter register or a whole disco. Case-insensitive, because the stored key
   * is typed by a human.
   */
  const overrideServiceId =
    catalogueKind === "electricity" ? electricityServiceIdOverride(map, opts.productKey) : null;

  const serviceID = overrideServiceId ?? serviceIdFor(catalogueKind, opts.productKey);
  if (!serviceID) return null;

  if (catalogueKind === "electricity") {
    /*
     * Electricity is not catalogue-priced: the customer chooses the amount and the "variation" is
     * only the meter register. So there is no package price to compare against, and the guard that
     * matters instead is `merchant-verify` — which the route has already run through
     * `bills.verifyBillerCustomer`, now provider-aware.
     */
    const meterType = String(opts.productKey).split(":")[1]?.trim().toLowerCase();
    return {
      serviceID,
      variationCode: meterType === "postpaid" ? "postpaid" : "prepaid",
    };
  }

  // ── Cable ────────────────────────────────────────────────────────────────
  /*
   * ── IDENTITY FIRST, PRICE SECOND ──────────────────────────────────────────
   *
   * `opts.itemId` is the provider product code the bill catalogue resolved for THIS provider
   * (`bill_catalogue_provider_mappings.provider_product_code`). It was already being passed in by
   * the cable route and 9PSB already honours it — this module declared it and never read it, so a
   * curated mapping reached 9PSB and was silently ignored here. That is why cable could only ever
   * be matched by price on the fallback.
   *
   * Accepted either fully qualified as `serviceID:variation_code`, or as a bare `variation_code`
   * which is qualified with the service id derived from our own product key.
   */
  const legacyMapped = map.cable?.[opts.productKey] ?? map.cable?.[opts.productKey.toLowerCase()];
  const curatedCode = (() => {
    const raw = (opts.itemId ?? "").trim();
    if (!raw) return legacyMapped;
    if (raw.includes(":")) return raw;
    const svc = serviceIdFor("cable", opts.productKey);
    return svc ? `${svc}:${raw}` : legacyMapped;
  })();

  /*
   * ── NO MAPPING, NO VEND ───────────────────────────────────────────────────
   *
   * `opts.amount` is PulsePay's RETAIL price and is unrelated to any provider's bouquet price by
   * design. So it cannot identify a package, and the price-matching fallback that used to stand in
   * for identity here has been removed rather than merely de-prioritised: matching a retail figure
   * against VTpass's catalogue would pick whichever bouquet happened to cost about what we charge,
   * which is how somebody who bought Compact ends up with Compact Plus.
   *
   * Identity comes from the operator's mapping alone, verified against both providers' own package
   * names and codes in the bill catalogue screen.
   */
  if (!curatedCode) {
    console.error(
      `[VtpassBills] cable ${opts.productKey} (tx ${opts.transactionId}) has no mapped VTpass ` +
        `variation code. A bouquet is never inferred from the amount charged — that is PulsePay's ` +
        `retail price, not VTpass's. Map this package in the bill catalogue. Reporting unconfigured; ` +
        `nothing was sent.`,
    );
    return null;
  }

  const pkg = await resolveVtpassPackage({
    kind: "cable",
    productKey: opts.productKey,
    amount: opts.amount,
    mappedValue: curatedCode,
  });
  if (!pkg) return null;

  {
    /*
     * ── AN UNVERIFIABLE COST IS NOT A COST OF ZERO ──────────────────────────
     *
     * A mapped code is honoured even when VTpass's catalogue could not be read, and in that case its
     * `amount` is an echo of what we collected rather than their price — so the cost check below would
     * compare a number against itself and pass vacuously. Refused instead: this is the FALLBACK
     * provider, the primary has already been tried, and vending blind is how a bouquet gets bought
     * above retail with nothing to notice it.
     */
    if (!pkg.priceKnown) {
      console.error(
        `[VtpassBills] cable ${opts.productKey} (tx ${opts.transactionId}): mapped variation ` +
          `"${pkg.variationCode}" is not in VTpass's catalogue, so its cost cannot be established. ` +
          `Refusing rather than vending blind — nothing was sent.`,
      );
      return null;
    }

    /*
     * WHICH bouquet is already decided by the mapping, so the remaining question is whether we
     * collected enough to pay for it. See `coversCost`: this protects the float without requiring the
     * two catalogues to agree on a price, which they never will.
     */
    if (!coversCost(opts.amount, pkg.amount)) {
      console.error(
        `[VtpassBills] BELOW COST for ${opts.productKey} (tx ${opts.transactionId}): customer was ` +
          `debited ₦${opts.amount} but VTpass charges ₦${pkg.amount} for "${pkg.name}" ` +
          `(${pkg.variationCode}). Refusing — vending would cost PulsePay more than it collected. ` +
          `Reconcile the catalogue prices or map this product to a package we can cover.`,
      );
      return null;
    }
    /*
     * Covered, so the vend proceeds — but a large gap is still worth surfacing. It is not a loss
     * (we are up on the trade), it means the CUSTOMER was charged from the primary provider's
     * dearer catalogue, which is a refund-liability and pricing question for whoever owns the
     * catalogue. `recordProviderCost` books the exact margin; this makes it visible in the log at
     * the moment it happens.
     */
    if (opts.amount - pkg.amount > vtpassPriceToleranceNgn()) {
      console.warn(
        `[VtpassBills] PRICE GAP for ${opts.productKey} (tx ${opts.transactionId}): collected ` +
          `₦${opts.amount}, VTpass cost ₦${pkg.amount} — vending the mapped bouquet ` +
          `"${pkg.name}". Margin ₦${(opts.amount - pkg.amount).toFixed(2)} is recorded against ` +
          `this transaction. The customer paid the primary provider's price for this package.`,
      );
    }
  }

  return {
    serviceID: pkg.serviceID,
    variationCode: pkg.variationCode,
    // Always a bouquet CHANGE. A renewal needs VTpass's own `Renewal_Amount`, which is only known
    // after merchant-verify and can be discounted below list — so it cannot be reconciled against a
    // debit that was computed from the primary provider's catalogue. Renewals stay with 9PSB.
    subscriptionType: "change",
    catalogueAmount: pkg.amount,
  };
}

// ── Ledger helpers ───────────────────────────────────────────────────────────

async function markTx(txId: number, status: string): Promise<void> {
  await db.update(transactions).set({ status }).where(eq(transactions.id, txId));
}

async function refundOnce(txId: number, walletId: number, amount: number, note: string): Promise<boolean> {
  const refundRef = `REFUND-${txId}`;
  try {
    await storage.creditWallet(walletId, amount, note, "bill_refund", { gatewayReference: refundRef });
    return true;
  } catch (err: any) {
    // The partial unique index `uniq_bill_refund_ref` rejecting a second credit means the refund
    // already happened. That is success, not failure — and it has to be classified by walking the
    // `cause` chain, because Drizzle wraps the driver error. See refundGuard.ts.
    if (isDuplicateRefund(err)) return false;
    throw err;
  }
}

/**
 * Claim this transaction for VTpass and persist the request id, in one conditional write.
 *
 * `WHERE bill_provider IS NULL` is what makes it a claim rather than an assignment: exactly one
 * attempt can ever own a row, so a duplicate `deliverBill` cannot mint a second request id and
 * buy the same thing twice.
 */
async function claimVend(
  txId: number,
  requestId: string,
): Promise<
  | { claimed: true }
  | { claimed: false; heldBy: string | null; existingRef: string | null }
> {
  const rows = await db
    .update(transactions)
    .set({ gatewayTransactionReference: requestId, billProvider: VTPASS_PROVIDER })
    .where(and(eq(transactions.id, txId), isNull(transactions.billProvider)))
    .returning({ id: transactions.id });
  if (rows.length) return { claimed: true };

  const [row] = await db
    .select({
      billProvider: transactions.billProvider,
      ref: transactions.gatewayTransactionReference,
    })
    .from(transactions)
    .where(eq(transactions.id, txId));
  return { claimed: false, heldBy: row?.billProvider ?? null, existingRef: row?.ref ?? null };
}

/**
 * Undo a claim for an attempt VTpass refused outright.
 *
 * Guarded on BOTH the provider and the exact reference, so a concurrent writer that has since
 * taken the row is never clobbered. Without this, a rejected attempt would leave a stored
 * reference the reconciler requeried for ever against a request that was never accepted — and
 * would block the fallback chain from handing the row to the next provider.
 */
async function releaseClaim(txId: number, requestId: string): Promise<void> {
  await db
    .update(transactions)
    .set({ gatewayTransactionReference: null, billProvider: null })
    .where(
      and(
        eq(transactions.id, txId),
        eq(transactions.billProvider, VTPASS_PROVIDER),
        eq(transactions.gatewayTransactionReference, requestId),
      ),
    );
}

/** Record what the vend really cost, when the provider told us. Never throws. */
async function captureCost(opts: DeliverBillOpts, reply: VtpassReply): Promise<void> {
  const cost = reply.cost ?? costOf(reply.envelope);
  if (!cost) return;
  await recordProviderCost({
    provider: VTPASS_PROVIDER,
    kind: opts.kind,
    transactionId: opts.transactionId,
    faceValue: cost.faceValue,
    commission: cost.commission,
    totalCharged: cost.totalCharged,
    /*
     * `refundAmount` IS what the customer was debited — a full refund is, by definition, what
     * they paid. The routes compute it as face value less our discount and pass it here for
     * exactly that purpose.
     */
    customerPaid: opts.refundAmount,
    rate: cost.rate,
  });
}

// ── Delivery ─────────────────────────────────────────────────────────────────

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  if (!vtpassConfigured()) return { status: "unconfigured" };
  if (!SERVED_KINDS.includes(opts.kind)) {
    // Not a refusal — a statement that this provider does not serve the product, so the chain
    // may safely try the next one. See the scope note at the top of the file.
    return { status: "unconfigured" };
  }
  const kind = opts.kind as VtpassBillKind;

  const product = await resolveProductForKind(kind, opts);
  if (!product) {
    console.log(
      `[VtpassBills] ${kind}/${opts.productKey} is not mapped or not priceable for VTpass ` +
        `(tx ${opts.transactionId}) — leaving it to the next provider.`,
    );
    return { status: "unconfigured" };
  }

  const requestId = vtpassRequestId(kind, opts.transactionId);

  /**
   * Refund, and record VTpass's own verdict on the row.
   *
   * `evidence` is `reply.reason` — the same string `settleVend` writes into `provider_status` when
   * it resolves a vend later. Writing it here too means a bill that failed synchronously and one
   * that failed on requery leave the same shape of record behind, so a query for "why did this
   * fail" does not need to know which path resolved it. See bills/outcomeRecord.ts.
   *
   * `provider` is passed even though `claimVend` has already stamped it: `markBillRefunded`
   * COALESCEs, so the existing claim wins and this is a no-op on the happy path. It matters when
   * the claim never happened — a refund on a row with `bill_provider` NULL is exactly the record
   * that could not answer the owner's question about the DStv payments.
   *
   * The note names no reference deliberately. `resolveExisting` is handed this same closure while
   * working on a DIFFERENT reference — the one already stored on the row — so a note built from
   * `requestId` here would confidently cite an id that was never sent. The row already carries
   * the authoritative one in `gateway_transaction_reference`.
   */
  const doRefund = async (message: string, evidence: string): Promise<DeliverBillResult> => {
    await markBillRefunded({
      transactionId: opts.transactionId,
      provider: VTPASS_PROVIDER,
      evidence,
      note:
        `VTpass declined ${opts.kind}/${opts.productKey} (${evidence}). ` +
        `Wallet refunded in full.`,
    });
    await refundOnce(opts.transactionId, opts.walletId, opts.refundAmount, opts.refundNote);
    return { status: "refunded", message };
  };

  // ── WRITE-AHEAD. Committed before any HTTP call. See the header. ───────────
  const claim = await claimVend(opts.transactionId, requestId);
  if (!claim.claimed) {
    if (claim.heldBy === VTPASS_PROVIDER && isVtpassRequestId(claim.existingRef)) {
      /*
       * A VTpass attempt for this transaction already exists. Its reference is the only one
       * VTpass will recognise, so ASK about it — never pay again. A fresh request id would be a
       * brand-new purchase as far as VTpass is concerned.
       */
      console.warn(
        `[VtpassBills] tx ${opts.transactionId} already has VTpass attempt ${claim.existingRef} ` +
          `— requerying instead of paying again.`,
      );
      return resolveExisting(opts, claim.existingRef!, doRefund);
    }
    /*
     * Held by a different provider. The chain should never reach us in that case, so this is
     * defensive — and the safe answer is to touch nothing: that provider's reconciler owns the
     * row. Reporting `pending` keeps the money where it is and refunds nothing.
     */
    console.error(
      `[VtpassBills] CRITICAL: tx ${opts.transactionId} is held by "${claim.heldBy}" ` +
        `(ref ${claim.existingRef ?? "none"}) — VTpass will not touch it.`,
    );
    return { status: "pending", providerRef: claim.existingRef ?? undefined };
  }

  let reply: VtpassReply;
  try {
    reply = await pay(buildPayInput(kind, requestId, product, opts));
  } catch (err: any) {
    /*
     * Silence, not a verdict. A timeout or a socket failure says nothing about whether VTpass
     * accepted and vended, so this is the one case where refunding could pay twice and re-paying
     * could charge twice. Park it; the reconciler owns it, and the reference is already stored.
     */
    console.warn(
      `[VtpassBills] ${kind} ${requestId} unconfirmed ` +
        `(${isVtpassTimeout(err) ? "timeout" : String(err?.message ?? err)}) — parking as processing.`,
    );
    await markTx(opts.transactionId, "processing");
    return { status: "pending", providerRef: requestId };
  }

  switch (reply.verdict) {
    case "DELIVERED": {
      await markTx(opts.transactionId, "completed");
      await captureCost(opts, reply);
      /*
       * A prepaid electricity vend the customer cannot use is a failed vend from their point of
       * view, so the token is read on every path that can conclude DELIVERED — here and in
       * `settleVend`. It arrives in `purchased_code`, the same field that is an empty string for
       * airtime, data and TV.
       */
      const token = purchasedTokenOf(reply.envelope);
      if (token) console.log(`[VtpassBills] ${kind} ${requestId} returned a token for the customer`);
      return { status: "delivered", providerRef: requestId, ...(token ? { token } : {}) };
    }

    case "FAILED":
      console.warn(
        `[VtpassBills] ${kind} ${requestId} declined by VTpass (${reply.reason}) — refunding.`,
      );
      return doRefund(
        reply.reason.includes("code 013")
          ? "That amount is below the minimum for this product."
          : reply.reason.includes("code 017")
            ? "That amount is above the maximum for this product."
            : "We could not complete this top-up. Your wallet has been refunded.",
        reply.reason,
      );

    case "NO_ATTEMPT":
      /*
       * VTpass rejected the request before vending. Give the row back so the chain can try the
       * next provider with a clean slate — and log the code, because most reasons in this class
       * are ours to fix (empty prepaid wallet, un-whitelisted product, wrong credentials).
       */
      await releaseClaim(opts.transactionId, requestId);
      console.error(
        `[VtpassBills] VTpass refused ${kind}/${opts.productKey} outright (${reply.reason}) ` +
          `— tx ${opts.transactionId} released to the next provider.` +
          (vtpassCodeOf(reply.envelope) === "018"
            ? " VTPASS WALLET IS EMPTY — top it up."
            : ""),
      );
      return { status: "unconfigured", message: reply.reason };

    case "INDETERMINATE":
    default:
      /*
       * 099, 014, 019, 089, `000` with a pending status, an unreadable body. Explicitly NOT a
       * failure: `014` and `019` are VTpass's own duplicate guards telling us a request was
       * already accepted, so refunding here is how a delivered top-up gets given back for free.
       */
      console.log(
        `[VtpassBills] ${kind} ${requestId} indeterminate (${reply.reason}) — processing, reconciler owns it.`,
      );
      await markTx(opts.transactionId, "processing");
      return { status: "pending", providerRef: requestId };
  }
}

/**
 * A VTpass attempt already exists for this row: requery it rather than pay again.
 *
 * Only a DELIVERED or FAILED answer is acted on. Anything else stays `processing`, because the
 * one thing worse than a slow resolution here is a second purchase.
 */
async function resolveExisting(
  opts: DeliverBillOpts,
  existingRef: string,
  doRefund: (message: string, evidence: string) => Promise<DeliverBillResult>,
): Promise<DeliverBillResult> {
  let reply: VtpassReply;
  try {
    reply = await requery(existingRef);
  } catch (err: any) {
    await markTx(opts.transactionId, "processing");
    return { status: "pending", providerRef: existingRef };
  }
  if (reply.verdict === "DELIVERED") {
    await markTx(opts.transactionId, "completed");
    await captureCost(opts, reply);
    return { status: "delivered", providerRef: existingRef };
  }
  if (reply.verdict === "FAILED") {
    return doRefund(
      "We could not complete this top-up. Your wallet has been refunded.",
      `requery of existing attempt ${existingRef} returned FAILED: ${reply.reason}`,
    );
  }
  await markTx(opts.transactionId, "processing");
  return { status: "pending", providerRef: existingRef };
}

// ── Reconciliation ───────────────────────────────────────────────────────────

/**
 * How long a `processing` VTpass vend may go unconfirmed before a human is asked about it.
 *
 * Identical policy to psb-bills.ts, and for the identical reason. Neither host settles an
 * unconfirmed vend automatically any more: the deadline ESCALATES it to
 * `reconciliation_status = REQUIRED` and leaves the row `processing`, which is what it truthfully is.
 *
 * The sandbox used to refund here, on the reasoning that nothing was really vended. That reasoning
 * has been disproved by measurement on the 9PSB side and was never sound on this one — a vend whose
 * result we never received is a vend we know nothing about, and `015 INVALID REQUEST ID` in
 * particular can mean "never arrived" OR "VTpass's records are lagging". Refunding on an absence of
 * evidence produced the one outcome that costs us twice: the customer keeps the service and the money.
 *
 * The two windows differ because the SLAs do, not because sandbox money is imaginary.
 */
const SANDBOX_TERMINAL_MS = Number.parseInt(process.env.VTPASS_SANDBOX_STUCK_MS ?? "1800000", 10);
const PRODUCTION_ESCALATE_MS = 24 * 60 * 60 * 1000;

export type SettleOutcome =
  | "completed"
  | "refunded"
  | "unresolved"
  | "no_reference"
  | "not_pending"
  | "not_ours";

/**
 * Settle ONE pending VTpass vend by asking VTpass what happened.
 *
 * ── THIS IS THE ONLY PLACE A VTPASS VEND IS SETTLED ──────────────────────────
 *
 * Extracted so the reconciler sweep and the inbound callback share it literally, rather than each
 * having its own copy of "requery, then decide". A callback that settled independently would be a
 * second money-moving path by definition — and this provider's callbacks are UNAUTHENTICATED (see
 * webhooks/vtpassCallback.ts), so it is the one place where a second path would also be
 * attacker-reachable.
 *
 * The callback therefore contributes nothing but a nudge: it names a reference, and everything
 * that follows is this function requerying VTpass over an authenticated server-to-server call and
 * applying exactly the same rules the sweep would have applied minutes later.
 *
 * `allowTerminalResolution` is the sweep's age-based policy and is off for a callback. It originally
 * mattered because that branch refunded, so a forged callback would have been a way to make PulsePay
 * pay out. That branch no longer moves money — but the gate stays, because a forged callback would
 * otherwise let an anonymous caller stamp `reconciliation_status = REQUIRED` and a note of its
 * choosing onto any row it can name. Filling the reconciliation queue with fabricated entries is a
 * cheaper attack than a refund and a more effective one: it discredits the queue an operator relies on
 * to find real losses. The age-based deadline belongs to the sweep, which is the only caller that
 * knows nothing forged it.
 */
export async function settleVend(
  tx: {
    id: number;
    type: string;
    amount: unknown;
    status: string | null;
    fromWalletId: number | null;
    billProvider: string | null;
    gatewayTransactionReference: string | null;
    createdAt: Date | string | null;
  },
  opts: { allowTerminalResolution?: boolean; source: string },
): Promise<SettleOutcome> {
  const tag = `[VtpassSettle:${opts.source}]`;

  if (tx.billProvider !== VTPASS_PROVIDER) {
    console.warn(`${tag} tx ${tx.id} is not a VTpass vend (bill_provider=${tx.billProvider ?? "null"}) — ignoring.`);
    return "not_ours";
  }
  if (tx.status !== "processing") {
    // Already settled. Not an error: a callback and the sweep can legitimately race.
    return "not_pending";
  }

  const ref = tx.gatewayTransactionReference;
  if (!isVtpassRequestId(ref)) {
    /*
     * No usable reference. This should be impossible — the reference is written before the call —
     * so it means something cleared the column, and there is NO way to ask VTpass about this vend.
     * Loud, and left alone: a refund here would be a guess with a customer's money, and a re-pay
     * would be a second purchase.
     */
    console.error(
      `${tag} CRITICAL: tx ${tx.id} is marked VTpass but its reference ("${ref ?? "none"}") is not ` +
        `a VTpass request id — cannot requery. Needs manual review.`,
    );
    return "no_reference";
  }

  const reply = await requery(ref!);

  /*
   * Record that we asked, and what we were told, BEFORE interpreting it.
   *
   * Written unconditionally — including for a reply we cannot interpret — so that "are we still
   * trying?" has an answer even on a row that never resolves. That was the first question anybody
   * asked about a stuck payment and it had none.
   *
   * `sql` increment rather than read-modify-write, so the sweep and an inbound callback racing on the
   * same row cannot lose a count. Never allowed to throw: this is bookkeeping about a settlement, and
   * failing to write it must not prevent the settlement itself.
   */
  await db
    .update(transactions)
    .set({
      lastRequeryAt: new Date(),
      requeryAttempts: sql`${transactions.requeryAttempts} + 1`,
      providerStatus: reply.reason,
    })
    .where(eq(transactions.id, tx.id))
    .catch((err: any) =>
      console.warn(`${tag} could not record requery for tx ${tx.id}: ${err?.message}`),
    );

  if (reply.verdict === "DELIVERED") {
    await db
      .update(transactions)
      .set({ status: "completed" })
      .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")));
    if (reply.cost) {
      await recordProviderCost({
        provider: VTPASS_PROVIDER,
        kind: tx.type,
        transactionId: tx.id,
        faceValue: reply.cost.faceValue,
        commission: reply.cost.commission,
        totalCharged: reply.cost.totalCharged,
        // The debit on the row IS what the customer paid.
        customerPaid: Number(tx.amount),
        rate: reply.cost.rate,
      });
    }
    console.log(`${tag} tx ${tx.id} confirmed DELIVERED → completed`);
    return "completed";
  }

  if (reply.verdict === "FAILED") {
    /*
     * Conditional claim, so a concurrent pass or a late confirmation cannot double refund. The
     * predicate is unchanged; `claimBillRefund` carries it and records the reason in the same
     * statement. The bookkeeping write above already put `reply.reason` in `provider_status` — what
     * was missing was a sentence, so a refunded row and a row refunded synchronously now read the
     * same way.
     */
    const claimed = await claimBillRefund({
      transactionId: tx.id,
      provider: VTPASS_PROVIDER,
      evidence: reply.reason,
      note:
        `VTpass reported FAILED on requery of ${tx.type} #${tx.id} (${reply.reason}). ` +
        `Wallet refunded in full by the ${opts.source}.`,
    });
    if (claimed && tx.fromWalletId) {
      const did = await refundOnce(
        tx.id,
        tx.fromWalletId,
        Number(tx.amount),
        `Auto-refund: ${tx.type} #${tx.id} failed at provider`,
      );
      console.log(`${tag} tx ${tx.id} FAILED → refunded=${did}`);
    }
    return claimed ? "refunded" : "not_pending";
  }

  /*
   * Still unknown. `015 INVALID REQUEST ID` lands here deliberately: it means VTpass has no record
   * of the reference, which — because we write the reference BEFORE the call — genuinely can mean
   * the request never arrived. It can equally mean their records are lagging. Since "never
   * arrived" is not provable, it is NOT auto-refunded; it ages into the deadline branch below.
   */
  if (!opts.allowTerminalResolution) {
    console.log(`${tag} tx ${tx.id} still unresolved (${reply.reason}) — leaving it to the sweep.`);
    return "unresolved";
  }

  const terminalAfterMs = vtpassSandboxMode() ? SANDBOX_TERMINAL_MS : PRODUCTION_ESCALATE_MS;
  const escalateBefore = new Date(Date.now() - terminalAfterMs);
  if (!tx.createdAt || new Date(tx.createdAt) >= escalateBefore) return "unresolved";

  /*
   * From here on, sandbox and production do the SAME thing.
   *
   * They used to diverge: sandbox refunded, production logged an escalation and returned. Both halves
   * of that were wrong in opposite directions. The sandbox half moved a customer's money on no
   * evidence. The production half — where the money is real — recorded the escalation nowhere except
   * a log line, so the rows that most needed a human were the ones hardest to find.
   *
   * The deadline now means one thing on both hosts: flag it, and leave the money alone. Only the
   * window differs, because the SLAs differ.
   */
  /*
   * ── UNRESOLVED PAST THE SLA → RECONCILIATION, NEVER A REFUND ──────────────
   *
   * `015 INVALID REQUEST ID` reaches here, and the note further up already explains why it cannot be
   * read as failure: it can mean the request never arrived, or that VTpass's records are lagging, and
   * "never arrived" is not provable. Refunding on it contradicted that same reasoning thirty minutes
   * later. The row therefore keeps the status it truthfully has and a human is asked.
   */
  const claimed = await db
    .update(transactions)
    .set({
      reconciliationStatus: RECONCILIATION_REQUIRED,
      providerStatus: reply.reason,
      reconciliationNote:
        `VTpass gave no definitive verdict within ${Math.round(terminalAfterMs / 60000)}m ` +
        `(${reply.reason}). The vend may have been delivered — confirm with VTpass before refunding.`,
    })
    /*
     * Still `processing` AND not already flagged: a concurrent pass must not re-flag, so the note
     * stays the first diagnosis rather than the latest overwrite.
     */
    .where(
      and(
        eq(transactions.id, tx.id),
        eq(transactions.status, "processing"),
        isNull(transactions.reconciliationStatus),
      ),
    )
    .returning({ id: transactions.id });
  if (claimed.length) {
    console.error(
      `${tag} RECONCILIATION REQUIRED: tx ${tx.id} (${tx.type}) unresolved after ` +
        `${Math.round(terminalAfterMs / 60000)}m — VTpass says ${reply.reason}. ` +
        `NOT refunded: no definitive failure, so the vend may have landed.`,
    );
  }
  return "unresolved";
}

/**
 * Settle whatever vend a VTpass reference belongs to.
 *
 * The callback's entry point. Looks the reference up in OUR ledger first, which is the security
 * boundary: a reference we did not mint and store resolves to nothing and does nothing, so an
 * unauthenticated callback naming an arbitrary string cannot move money or even reach VTpass.
 */
export async function settleByReference(
  reference: string,
  source: string,
): Promise<{ outcome: SettleOutcome; transactionId: number | null }> {
  if (!isVtpassRequestId(reference)) return { outcome: "not_ours", transactionId: null };
  const [tx] = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.gatewayTransactionReference, reference),
        eq(transactions.billProvider, VTPASS_PROVIDER),
      ),
    )
    .limit(1);
  if (!tx) return { outcome: "not_ours", transactionId: null };
  return { outcome: await settleVend(tx, { source }), transactionId: tx.id };
}

export async function reconcilePendingBills(): Promise<void> {
  if (!vtpassConfigured()) return;

  const now = Date.now();
  const sandbox = vtpassSandboxMode();
  const terminalAfterMs = sandbox ? SANDBOX_TERMINAL_MS : PRODUCTION_ESCALATE_MS;
  const escalateBefore = new Date(now - terminalAfterMs);

  /*
   * Scoped by `bill_provider`, which is the reason that column exists. A VTpass reference cannot
   * be recomputed from the row, so unlike the other two reconcilers this one cannot identify its
   * own work by rebuilding a reference and seeing if it matches — it has to be told.
   */
  const stale = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.billProvider, VTPASS_PROVIDER),
        eq(transactions.status, "processing"),
        inArray(transactions.type, SERVED_KINDS as unknown as string[]),
        lt(transactions.createdAt, new Date(now - 3 * 60 * 1000)),
      ),
    );
  // Deliberately not an early return: the self-heal pass at the bottom must run on every sweep,
  // not only when there also happens to be something pending. See the same note in psb-bills.ts.
  if (stale.length) {
    console.log(`[VtpassBillRecon] Checking ${stale.length} pending VTpass bill transaction(s)`);
  }

  for (const tx of stale) {
    /*
     * The same backoff the 9PSB reconciler applies, from the same module. Two copies of a retry
     * policy drift, and the drift only shows up as an unexplained difference between the two
     * providers' requery counts.
     *
     * Only the SWEEP is gated. A callback still settles immediately — an unauthenticated nudge is
     * not allowed to resolve anything, but it is allowed to make us look, and rate-limiting our
     * response to a provider volunteering an answer would be backwards.
     */
    if (!isRequeryDue(tx)) {
      console.log(`[VtpassBillRecon] tx ${tx.id} not due yet — ${describeBackoff(tx)}`);
      continue;
    }
    try {
      await settleVend(tx, { allowTerminalResolution: true, source: "reconciler" });
    } catch (err: any) {
      console.error(`[VtpassBillRecon] Error reconciling tx ${tx.id}: ${err?.message}`);
    }
  }

  /*
   * Self-heal, matching the other two reconcilers: a row marked `refunded` with no matching
   * `REFUND-<id>` credit means the status write landed and the credit did not.
   */
  try {
    const rows: any = await db.execute(sql`
      SELECT t.id, t.from_wallet_id AS "fromWalletId", t.amount, t.type
      FROM transactions t
      WHERE t.status = 'refunded'
        AND t.bill_provider = ${VTPASS_PROVIDER}
        AND t.type IN ('airtime','data')
        AND NOT EXISTS (
          SELECT 1 FROM transactions r
          WHERE r.type = 'bill_refund'
            AND r.gateway_transaction_reference = 'REFUND-' || t.id::text
        )
    `);
    for (const r of (rows?.rows ?? rows ?? []) as any[]) {
      if (!r?.fromWalletId) continue;
      const did = await refundOnce(
        Number(r.id),
        Number(r.fromWalletId),
        Number(r.amount),
        `Auto-refund (self-heal): ${r.type} #${r.id}`,
      );
      console.warn(`[VtpassBillRecon] SELF-HEAL: re-issued missing refund for tx ${r.id} — credited=${did}`);
    }
  } catch (err: any) {
    console.error(`[VtpassBillRecon] self-heal pass failed: ${err?.message}`);
  }
}
