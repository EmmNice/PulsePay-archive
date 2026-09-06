/**
 * What a recurring charge should cost TODAY, not when it was set up.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What the engine did before
 *
 * It read `subscriptions.amount` — a string captured once at sign-up — and debited exactly that,
 * for ever. No catalogue was consulted at execution time and `fees.ts` was never imported.
 *
 * Two consequences, both live:
 *
 *   - **A tariff rise broke the renewal.** DSTV Compact goes from ₦19,000 to ₦21,000; the engine
 *     kept sending ₦19,000, the provider rejected or under-delivered, and `settleDelivery` marked
 *     it refunded. The subscription failed every month until somebody noticed, and the customer's
 *     television went off for a reason nothing in the app explained.
 *   - **Recurring renewals escaped the convenience fee** that the equivalent interactive purchase
 *     charges. A revenue leak, and an inconsistency a customer could see: paying DSTV by hand cost
 *     ₦200 more than the same payment on a schedule.
 *
 * ## Which products actually have a live price
 *
 * Only the ones whose price we do not choose:
 *
 *   `data`        — the plan has a catalogue price per network. Re-priced.
 *   `cable`       — the bouquet has a provider price. Re-priced.
 *   `airtime`     — the customer picks the amount. ₦500 of airtime is ₦500; there is no tariff.
 *   `electricity` — likewise. You buy ₦5,000 of power, and how many units that is, is the
 *                   provider's business, not a price we could look up.
 *   `null` target — a standing commitment like rent, with nothing to buy at all.
 *
 * So this returns null for the last three, meaning "keep the stored amount". Returning a price for
 * a product whose amount the customer chose would be overwriting their decision.
 *
 * ## Never throws, and null is always safe
 *
 * Every path that cannot produce a confident answer returns null, and null means "charge what is
 * stored" — exactly the behaviour that shipped before this module existed. A catalogue outage
 * therefore degrades to the old behaviour rather than failing a renewal, which matters because
 * this runs unattended: a provider having a bad afternoon must not suspend a customer's DSTV.
 */

import { computeUtilityConvenienceFee, type FeeKind } from "../fees.js";
import { resolveCataloguePrice } from "../billerCatalogue.js";
import { resolveDataPlan } from "../dataPlans.js";
import type { ResolvedBillerTarget } from "./billerTarget.js";
import { checkMandate } from "./mandate.js";

/** The biller id inside a product key — `dstv` from `dstv:compact`. */
function billerIdOf(productKey: string): string {
  return String(productKey ?? "").split(":")[0] ?? "";
}

/** The item inside a product key — `compact` from `dstv:compact`. */
function itemOf(productKey: string): string {
  return String(productKey ?? "").split(":").slice(1).join(":");
}

/**
 * The provider's current price for this target, or null when there is nothing to look up.
 *
 * Null is not an error. It is the answer for airtime and electricity, whose amounts the customer
 * chose, and for any catalogue that cannot currently price the item.
 */
export async function livePriceFor(target: ResolvedBillerTarget): Promise<number | null> {
  try {
    if (target.kind === "cable") {
      const priced = await resolveCataloguePrice("cable", billerIdOf(target.productKey), itemOf(target.productKey));
      return priced && Number.isFinite(priced.amount) && priced.amount > 0 ? priced.amount : null;
    }

    if (target.kind === "data") {
      /*
       * Priced per NUMBER, not per network, because that is what `resolveDataPlan` does — the
       * catalogue is fetched for the MSISDN so a ported line gets its real network's prices.
       * `phoneNumber` is the destination on a data subscription; `customerId` carries it for the
       * broadband case, where it is an account number and there is no MSISDN lookup to make.
       */
      const phone = target.phoneNumber ?? target.customerId;
      if (!phone) return null;
      const resolved = await resolveDataPlan(phone, itemOf(target.productKey));
      if ("error" in resolved) return null;
      const price = Number(resolved.plan.price);
      return Number.isFinite(price) && price > 0 ? price : null;
    }

    // airtime, electricity — the amount is the customer's choice. Nothing to re-price.
    return null;
  } catch (err: any) {
    /*
     * Swallowed deliberately, and logged. This runs unattended on a schedule; a catalogue that is
     * briefly unreachable must degrade to the stored amount rather than fail a renewal.
     */
    console.warn(`[Subscriptions] could not re-price ${target.kind}/${target.productKey}: ${err?.message}`);
    return null;
  }
}

/** Which products carry an admin convenience fee. Mirrors the interactive purchase routes. */
function feeKindFor(kind: ResolvedBillerTarget["kind"]): FeeKind | null {
  if (kind === "cable") return "cable";
  if (kind === "electricity") return "electricity";
  // Airtime and data carry a discount, never a fee — see CheckoutSheet's note on the two being
  // mutually exclusive per product.
  return null;
}

export interface RecurringCharge {
  /** What to debit the wallet. */
  total: number;
  /** The product's own price — live if we could get one, otherwise the stored amount. */
  base: number;
  /** The admin convenience fee included in `total`. Zero for airtime and data. */
  fee: number;
  /** True when `base` came from the catalogue rather than the stored amount. */
  repriced: boolean;
  /**
   * Set when the charge is REFUSED because it exceeds the customer's mandate.
   *
   * The engine must not debit when this is present. It is a customer-readable sentence, because it
   * lands on the billing attempt row and in the notification explaining why the renewal did not
   * happen.
   */
  refusedReason?: string;
  /** The ceiling applied, for the audit trail. Null on rows that predate mandates. */
  ceiling: number | null;
}

/**
 * Price one cycle: live product price, plus the fee, checked against the mandate.
 *
 * ## Why the mandate check lives here and not in the engine
 *
 * Because it is the same decision as the pricing. Re-fetching a live price is only safe BECAUSE
 * there is a ceiling — without one, "charge whatever the catalogue returns" means a background job
 * debits a customer on the strength of a third-party response, and a provider pricing error or a
 * units mix-up becomes a debit nobody authorised. The two halves are one rule and are computed
 * together so they cannot be applied separately.
 *
 * A charge that has FALLEN is always allowed: debiting less than the customer authorised needs no
 * further permission.
 */
export async function priceRecurringCharge(opts: {
  storedAmount: number;
  target: ResolvedBillerTarget | null;
  authorisedMaxAmount: string | number | null | undefined;
}): Promise<RecurringCharge> {
  const { storedAmount, target } = opts;

  // No delivery target — a standing commitment like rent. Nothing to price, nothing to add.
  if (!target) {
    return { total: storedAmount, base: storedAmount, fee: 0, repriced: false, ceiling: null };
  }

  const live = await livePriceFor(target);
  const base = live ?? storedAmount;
  const repriced = live !== null && live !== storedAmount;

  const feeKind = feeKindFor(target.kind);
  const fee = feeKind ? await computeUtilityConvenienceFee(feeKind, billerIdOf(target.productKey)) : 0;

  // Through kobo so the total cannot carry a fractional kobo into a numeric(12,2) column.
  const total = Math.round((base + fee) * 100) / 100;

  const mandate = checkMandate({
    amount: total,
    storedAmount,
    authorisedMaxAmount: opts.authorisedMaxAmount,
  });

  return {
    total,
    base,
    fee,
    repriced,
    ceiling: mandate.ceiling,
    ...(mandate.ok ? {} : { refusedReason: mandate.reason }),
  };
}
