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

/** The bill kinds a subscription can deliver. Mirrors `bills.BillKind`. */
export const SUBSCRIPTION_BILLER_KINDS = ["airtime", "data", "cable", "electricity"] as const;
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
 */
export function describeTarget(target: ResolvedBillerTarget): string {
  switch (target.kind) {
    case "airtime":
      return `${target.productKey} airtime for ${target.customerId}`;
    case "data":
      return `${target.productKey.split(":")[0]} data for ${target.customerId}`;
    case "cable":
      return `${target.productKey.replace(":", " ")} on ${target.customerId}`;
    case "electricity":
      return `${target.productKey.split(":")[0]} electricity for meter ${target.customerId}`;
  }
}
