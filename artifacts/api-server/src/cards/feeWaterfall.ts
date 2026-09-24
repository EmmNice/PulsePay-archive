export type FeeSource = "usd_card" | "ngn_card" | "ngn_wallet";

export interface WaterfallInput {
  feeUsd: number;
  fxRate: number;
  targetCard: { currency: string | null; balance: string | number; status: string } | null;
  ngnCard?: { balance: string | number; status: string } | null;
  walletNgn: string | number;
}

export interface WaterfallPlan {
  source: FeeSource | null;
  amount: number;
  currency: "USD" | "NGN";
  feeNgn: number;
  feeUsd: number;
  fxRate: number;
  considered: Array<{ source: FeeSource; available: number; required: number; usable: boolean; reason?: string }>;
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function num(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === "number" ? v : Number.parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
}

export function isCollectable(status: string | null | undefined): boolean {
  const s = String(status ?? "").toLowerCase();
  return s === "active" || s === "frozen" || s.endsWith("_pending");
}

export function planFeeCollection(input: WaterfallInput): WaterfallPlan {
  const feeUsd = round2(num(input.feeUsd));
  const fxRate = num(input.fxRate);
  const rateUsable = Number.isFinite(fxRate) && fxRate > 0;
  const feeNgn = rateUsable ? round2(feeUsd * fxRate) : 0;

  const considered: WaterfallPlan["considered"] = [];
  const base = { feeNgn, feeUsd, fxRate };

  const target = input.targetCard;
  const targetCurrency = String(target?.currency ?? "").toUpperCase();
  if (target && targetCurrency === "USD") {
    const available = round2(num(target.balance));
    const usable = isCollectable(target.status) && available >= feeUsd && feeUsd > 0;
    considered.push({
      source: "usd_card",
      available,
      required: feeUsd,
      usable,
      reason: !isCollectable(target.status)
        ? `card status ${target.status} cannot be debited`
        : available < feeUsd ? "insufficient card balance" : undefined,
    });
    if (usable) return { ...base, source: "usd_card", amount: feeUsd, currency: "USD", considered };
  }

  if (target && targetCurrency && targetCurrency !== "USD") {
    const available = round2(num(target.balance));
    const usable = rateUsable && isCollectable(target.status) && available >= feeNgn && feeNgn > 0;
    considered.push({
      source: "ngn_card",
      available,
      required: feeNgn,
      usable,
      reason: !rateUsable ? "no usable FX rate"
        : !isCollectable(target.status) ? `card status ${target.status} cannot be debited`
        : available < feeNgn ? "insufficient card balance" : undefined,
    });
    if (usable) return { ...base, source: "ngn_card", amount: feeNgn, currency: "NGN", considered };
  }

  if (input.ngnCard) {
    const available = round2(num(input.ngnCard.balance));
    const usable = rateUsable && isCollectable(input.ngnCard.status) && available >= feeNgn && feeNgn > 0;
    considered.push({
      source: "ngn_card",
      available,
      required: feeNgn,
      usable,
      reason: !rateUsable ? "no usable FX rate"
        : !isCollectable(input.ngnCard.status) ? `card status ${input.ngnCard.status} cannot be debited`
        : available < feeNgn ? "insufficient card balance" : undefined,
    });
    if (usable) return { ...base, source: "ngn_card", amount: feeNgn, currency: "NGN", considered };
  }

  const wallet = round2(num(input.walletNgn));
  const walletUsable = rateUsable && wallet >= feeNgn && feeNgn > 0;
  considered.push({
    source: "ngn_wallet",
    available: wallet,
    required: feeNgn,
    usable: walletUsable,
    reason: !rateUsable ? "no usable FX rate" : wallet < feeNgn ? "insufficient wallet balance" : undefined,
  });
  if (walletUsable) return { ...base, source: "ngn_wallet", amount: feeNgn, currency: "NGN", considered };

  return { ...base, source: null, amount: 0, currency: "NGN", considered };
}

export function explainPlan(plan: WaterfallPlan): string {
  if (plan.source) {
    return `collect ${plan.currency === "USD" ? "$" : "₦"}${plan.amount.toFixed(2)} from ${plan.source}`;
  }
  return `NSF — ${plan.considered.map((c) => `${c.source}: ${c.available} < ${c.required}${c.reason ? ` (${c.reason})` : ""}`).join("; ")}`;
}
