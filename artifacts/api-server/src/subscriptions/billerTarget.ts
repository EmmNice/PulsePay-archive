import { productLine } from "../bills/productTitle.js";

export const SUBSCRIPTION_BILLER_KINDS = ["airtime", "data", "cable", "electricity"] as const;

export const SUBSCRIPTION_CREATABLE_KINDS = ["cable", "electricity"] as const;
export type SubscriptionCreatableKind = (typeof SUBSCRIPTION_CREATABLE_KINDS)[number];

export function isCreatableSubscriptionKind(v: unknown): v is SubscriptionCreatableKind {
  return typeof v === "string" && (SUBSCRIPTION_CREATABLE_KINDS as readonly string[]).includes(v);
}
export type SubscriptionBillerKind = (typeof SUBSCRIPTION_BILLER_KINDS)[number];

export interface SubscriptionBillerParams {
  network?: string | null;
  phoneNumber?: string | null;
  planId?: string | null;
  provider?: string | null;
  planName?: string | null;
  smartcardNumber?: string | null;
  meterNumber?: string | null;
  meterType?: string | null;
  itemId?: string | null;
}

export interface ResolvedBillerTarget {
  kind: SubscriptionBillerKind;
  productKey: string;
  customerId: string;
  needsValidation: boolean;
  itemId?: string;
  phoneNumber?: string;
}

export type BillerTargetResolution =
  | { ok: true; target: ResolvedBillerTarget }
  | { ok: false; reason: string };

const clean = (v: unknown): string => String(v ?? "").trim();
const digits = (v: unknown): string => clean(v).replace(/\D/g, "");

export function isSubscriptionBillerKind(v: unknown): v is SubscriptionBillerKind {
  return typeof v === "string" && (SUBSCRIPTION_BILLER_KINDS as readonly string[]).includes(v);
}

export function resolveBillerTarget(
  kind: unknown,
  rawParams: unknown,
): BillerTargetResolution {
  if (!isSubscriptionBillerKind(kind)) {
    return { ok: false, reason: "This subscription has no biller to pay." };
  }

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
        productKey: `${provider}:${planName}`,
        customerId: smartcard,
        needsValidation: true,
        ...(clean(p.itemId) ? { itemId: clean(p.itemId) } : {}),
      },
    };
  }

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

export function describeTarget(target: ResolvedBillerTarget): string {
  switch (target.kind) {
    case "airtime":
      return `${target.productKey} airtime for ${target.customerId}`;
    case "data":
      return `${target.productKey.split(":")[0]} data for ${target.customerId}`;
    case "cable":
      return productLine(target.kind, target.productKey.split(":").join(" "), target.customerId);
    case "electricity":
      return productLine(
        target.kind,
        `${target.productKey.split(":")[0]} electricity`,
        target.customerId,
      );
  }
}
