/**
 * What a subscription actually buys.
 *
 * ## The gap this closes
 *
 * A subscription was `{ name, amount, frequency, nextPaymentDate }` — a free-text name and a
 * schedule. The engine debited the wallet, wrote a `type: "subscription"` ledger row noted
 * `Paid <name> subscription`, and advanced the date. **Nothing called a vendor.** So a
 * customer could create "MTN Airtime ₦1,000 monthly" and be debited every month while
 * receiving no airtime, and neither the ledger nor the audit table would show anything
 * wrong: the money moved exactly as recorded, to nowhere.
 *
 * A subscription now optionally carries a DELIVERY TARGET — which biller, and the parameters
 * that biller needs. This module turns that target into the arguments `bills.deliverBill`
 * expects, and refuses to produce them when the parameters are incomplete.
 *
 * ## Why `billerKind` may still be null
 *
 * Existing subscriptions have no target and must not acquire one by inference. A row named
 * "Rent" or "Save for school fees" is a standing commitment the customer tracks, not a bill
 * we can pay, and guessing a biller from a free-text name would start sending strangers'
 * money to telcos. Null means "debit only, deliver nothing", which is exactly what every
 * existing row already does — so this change does not alter the meaning of a single stored
 * subscription.
 *
 * ## Why validation is pure and separate
 *
 * The engine runs unattended every fifteen minutes. If a target is malformed — a data plan
 * with no `planId`, a meter subscription with no meter number — the failure must be detected
 * BEFORE the wallet is debited, and it must be detected the same way every cycle. A pure
 * function that can be exhaustively tested is the only way to know that a target which
 * validated at creation still validates at billing time.
 */
import { productLine } from "../bills/productTitle.js";

/** The bill kinds a subscription can deliver. Mirrors `bills.BillKind`. */
/**
 * The bill kinds PulsePay will pay on a SCHEDULE.
 *
 * ── AIRTIME AND DATA WERE REMOVED, ON INSTRUCTION ───────────────────────────
 *
 * Both are still fully payable on demand — nothing about the airtime or data screens changed. What is
 * gone is standing instructions for them, and the reasoning holds up independently of the request:
 *
 *   - a data PLAN is a perishable reference. Its id comes live from the provider's catalogue and can
 *     be withdrawn from sale at any time, so a monthly renewal can find its bundle simply gone. The
 *     engine handles that honestly ("the data plan for this renewal is no longer saved") but the
 *     honest outcome is still a subscription that silently stops delivering.
 *   - airtime on a schedule is a standing instruction to spend money on something with no expiry.
 *     Nobody is cut off for not topping up on the 1st, so the recurring form of it protects against
 *     nothing and its only distinctive behaviour is charging a customer who forgot they set it up.
 *
 * Electricity and cable are the opposite on both counts: the product is stable (a meter, an IUC
 * number, a bouquet), and MISSING a payment has a consequence — the power goes off, the subscription
 * lapses. That is what a standing instruction is for.
 *
 * Removing values from this list is safe for EXISTING rows: `isSubscriptionBillerKind` starts
 * refusing them, so `resolveBillerTarget` reports an unpayable target and the engine skips the
 * renewal with a reason rather than charging for something it can no longer route. No customer is
 * debited for a product that has been withdrawn.
 */
export const SUBSCRIPTION_BILLER_KINDS = ["airtime", "data", "cable", "electricity"] as const;

/**
 * The kinds a NEW subscription may be created with.
 *
 * Narrower than `SUBSCRIPTION_BILLER_KINDS` above, which stays wide on purpose: schedules for airtime
 * and data already exist, and the engine has to keep describing and routing them so a customer can
 * see and cancel their own standing instruction. Narrowing the read type would make those rows
 * unreadable in the one screen that can stop them — and an unrecognised recurring charge is far worse
 * than one that is merely no longer offered.
 *
 * So creation is gated and reading is not. Same split as the staff-ID format change: what may be
 * MINTED is narrower than what must still be UNDERSTOOD.
 */
export const SUBSCRIPTION_CREATABLE_KINDS = ["cable", "electricity"] as const;
export type SubscriptionCreatableKind = (typeof SUBSCRIPTION_CREATABLE_KINDS)[number];

export function isCreatableSubscriptionKind(v: unknown): v is SubscriptionCreatableKind {
  return typeof v === "string" && (SUBSCRIPTION_CREATABLE_KINDS as readonly string[]).includes(v);
}
export type SubscriptionBillerKind = (typeof SUBSCRIPTION_BILLER_KINDS)[number];

/**
 * The per-biller parameters, as stored in `subscriptions.billerParams`.
 *
 * One flat shape rather than a discriminated union per kind, because it is persisted as JSON
 * and read back untyped — a union would give false confidence about a value that came out of
 * a jsonb column. `resolveBillerTarget` is what narrows it, and it treats every field as
 * untrusted.
 */
export interface SubscriptionBillerParams {
  /** airtime, data: the network id (MTN, GLO, AIRTEL, 9mobile). */
  network?: string | null;
  /** airtime, data: the line being topped up. */
  phoneNumber?: string | null;
  /** data: the provider's plan id. */
  planId?: string | null;
  /** cable: the provider (dstv, gotv, startimes). electricity: the disco. */
  provider?: string | null;
  /** cable: the bouquet name. */
  planName?: string | null;
  /** cable: the smartcard / IUC number. */
  smartcardNumber?: string | null;
  /** electricity: the meter number. */
  meterNumber?: string | null;
  /** electricity: prepaid | postpaid. */
  meterType?: string | null;
  /** electricity, cable: the provider's itemId when the biller requires one. */
  itemId?: string | null;
}

/** Everything `deliverBill` needs that is derived from the target. */
export interface ResolvedBillerTarget {
  kind: SubscriptionBillerKind;
  productKey: string;
  customerId: string;
  needsValidation: boolean;
  itemId?: string;
  /** Passed through for airtime/data receipts. */
  phoneNumber?: string;
}

export type BillerTargetResolution =
  | { ok: true; target: ResolvedBillerTarget }
  /**
   * `reason` is a customer-readable sentence, because it ends up on the billing attempt row
   * and in the notification explaining why a renewal did not happen. "Invalid params" would
   * tell the customer nothing they could act on.
   */
  | { ok: false; reason: string };

const clean = (v: unknown): string => String(v ?? "").trim();
const digits = (v: unknown): string => clean(v).replace(/\D/g, "");

export function isSubscriptionBillerKind(v: unknown): v is SubscriptionBillerKind {
  return typeof v === "string" && (SUBSCRIPTION_BILLER_KINDS as readonly string[]).includes(v);
}

/**
 * Turn a stored target into `deliverBill` arguments, or explain why it cannot be done.
 *
 * Total: every input is untrusted and every branch returns. A malformed target yields
 * `{ ok: false }` — never a partially-built target, and never a throw, because this runs
 * inside an unattended biller where an exception would abort a batch of unrelated
 * subscriptions.
 *
 * The product-key formats are NOT invented here; they mirror exactly what the interactive
 * bill routes send (`routes.ts`: airtime `network`, data `${network}:${planId}`,
 * cable/electricity `${provider}:${type}`). A subscription must reach the provider through
 * the same product identifiers as a manual purchase, or it would resolve to a different
 * product — or to none.
 */
export function resolveBillerTarget(
  kind: unknown,
  rawParams: unknown,
): BillerTargetResolution {
  if (!isSubscriptionBillerKind(kind)) {
    return { ok: false, reason: "This subscription has no biller to pay." };
  }

  // A jsonb column can contain anything, including null and a bare string.
  const p: SubscriptionBillerParams =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as SubscriptionBillerParams)
      : {};

  if (kind === "airtime" || kind === "data") {
    const network = clean(p.network).toUpperCase();
    const phone = digits(p.phoneNumber);
    if (!network) return { ok: false, reason: "The network for this renewal is missing." };
    if (phone.length !== 11) {
      return { ok: false, reason: "The phone number saved for this renewal is not valid." };
    }

    if (kind === "airtime") {
      return {
        ok: true,
        target: {
          kind,
          productKey: network,
          customerId: phone,
          needsValidation: false,
          phoneNumber: phone,
        },
      };
    }

    const planId = clean(p.planId);
    if (!planId) {
      return { ok: false, reason: "The data plan for this renewal is no longer saved." };
    }
    return {
      ok: true,
      target: {
        kind,
        // Same shape the data route sends: `${network}:${planId}`.
        productKey: `${network}:${planId}`,
        customerId: phone,
        needsValidation: false,
        phoneNumber: phone,
      },
    };
  }

  if (kind === "cable") {
    const provider = clean(p.provider);
    const smartcard = digits(p.smartcardNumber);
    const planName = clean(p.planName);
    if (!provider) return { ok: false, reason: "The TV provider for this renewal is missing." };
    if (!smartcard) {
      return { ok: false, reason: "The smartcard number saved for this renewal is missing." };
    }
    if (!planName) {
      return { ok: false, reason: "The bouquet for this renewal is no longer saved." };
    }
    return {
      ok: true,
      target: {
        kind,
        // Same `${provider}:${type}` shape the cable route sends, where type is the bouquet.
        productKey: `${provider}:${planName}`,
        customerId: smartcard,
        // Cable and electricity are validated with the provider before the vend.
        needsValidation: true,
        ...(clean(p.itemId) ? { itemId: clean(p.itemId) } : {}),
      },
    };
  }

  // electricity
  const disco = clean(p.provider);
  const meter = digits(p.meterNumber);
  const meterType = clean(p.meterType).toLowerCase();
  if (!disco) return { ok: false, reason: "The electricity provider for this renewal is missing." };
  if (!meter) return { ok: false, reason: "The meter number saved for this renewal is missing." };
  if (meterType !== "prepaid" && meterType !== "postpaid") {
    return { ok: false, reason: "The meter type for this renewal is missing." };
  }
  return {
    ok: true,
    target: {
      kind: "electricity",
      productKey: `${disco}:${meterType}`,
      customerId: meter,
      needsValidation: true,
      ...(clean(p.itemId) ? { itemId: clean(p.itemId) } : {}),
    },
  };
}

/**
 * A short description of what a renewal delivers, for the ledger note and notifications.
 *
 * Uses the target rather than the subscription's free-text name, because the name is
 * whatever the customer typed and the note has to say what actually happened to their money.
 *
 * ## Why cable and electricity now go through the display helper
 *
 * `productKey` is a LOOKUP KEY, not prose. For cable it is `provider:planName`, and `planName` is
 * the provider's slug — so `productKey.replace(":", " ")` put `dstv dstv-padi-n4-400` verbatim into
 * a refund note the customer reads, and the electricity branch put a bare ten-digit meter number
 * next to the word "meter". Both were reported.
 *
 * Only the note TEXT changes here. `productKey`, `customerId` and `itemId` are untouched, and
 * nothing in this function feeds `resolveBillerId`/`resolveBillsItemId` or the VTpass
 * `serviceID:variation_code` map — `resolveBillerTarget` above is what those read, and it is not
 * modified. Airtime and data keep their existing wording: neither carries a slug, and their
 * customer id is a phone number that already reads correctly.
 */
export function describeTarget(target: ResolvedBillerTarget): string {
  switch (target.kind) {
    case "airtime":
      return `${target.productKey} airtime for ${target.customerId}`;
    case "data":
      return `${target.productKey.split(":")[0]} data for ${target.customerId}`;
    case "cable":
      // `dstv dstv-padi-n4-400 on 2488624255` → `DStv Padi · Smartcard 2488 6242 55`.
      return productLine(target.kind, target.productKey.split(":").join(" "), target.customerId);
    case "electricity":
      // `eko electricity for meter 0412345` → `eko electricity · Meter 0412 345`.
      return productLine(
        target.kind,
        `${target.productKey.split(":")[0]} electricity`,
        target.customerId,
      );
  }
}
