import { computeUtilityConvenienceFee, type FeeKind } from "../fees.js";
import { resolveCataloguePrice } from "../billerCatalogue.js";
import { resolveDataPlan } from "../dataPlans.js";
import type { ResolvedBillerTarget } from "./billerTarget.js";
import { checkMandate } from "./mandate.js";

function billerIdOf(productKey: string): string {
  return String(productKey ?? "").split(":")[0] ?? "";
}

function itemOf(productKey: string): string {
  return String(productKey ?? "").split(":").slice(1).join(":");
}

export async function livePriceFor(target: ResolvedBillerTarget): Promise<number | null> {
  try {
    if (target.kind === "cable") {
      const priced = await resolveCataloguePrice("cable", billerIdOf(target.productKey), itemOf(target.productKey));
      return priced && Number.isFinite(priced.amount) && priced.amount > 0 ? priced.amount : null;
    }

    if (target.kind === "data") {
      const phone = target.phoneNumber ?? target.customerId;
      if (!phone) return null;
      const resolved = await resolveDataPlan(phone, itemOf(target.productKey));
      if ("error" in resolved) return null;
      const price = Number(resolved.plan.price);
      return Number.isFinite(price) && price > 0 ? price : null;
    }

    return null;
  } catch (err: any) {
    console.warn(`[Subscriptions] could not re-price ${target.kind}/${target.productKey}: ${err?.message}`);
    return null;
  }
}

function feeKindFor(kind: ResolvedBillerTarget["kind"]): FeeKind | null {
  if (kind === "cable") return "cable";
  if (kind === "electricity") return "electricity";
  return null;
}

export interface RecurringCharge {
  total: number;
  base: number;
  fee: number;
  repriced: boolean;
  refusedReason?: string;
  ceiling: number | null;
}

export async function priceRecurringCharge(opts: {
  storedAmount: number;
  target: ResolvedBillerTarget | null;
  authorisedMaxAmount: string | number | null | undefined;
}): Promise<RecurringCharge> {
  const { storedAmount, target } = opts;

  if (!target) {
    return { total: storedAmount, base: storedAmount, fee: 0, repriced: false, ceiling: null };
  }

  const live = await livePriceFor(target);
  const base = live ?? storedAmount;
  const repriced = live !== null && live !== storedAmount;

  const feeKind = feeKindFor(target.kind);
  const fee = feeKind ? await computeUtilityConvenienceFee(feeKind, billerIdOf(target.productKey)) : 0;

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
