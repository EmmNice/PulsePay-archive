import { formatCustomerIdentifier, sanitizeProductTitle } from "../bills/productTitle.js";
import type { FeeKind } from "../fees.js";
import type { SubscriptionBillerParams } from "./billerTarget.js";

export interface SubscriptionDisplaySource {
  name?: string | null;
  billerKind?: string | null;
  billerParams?: unknown;
  amount?: string | number | null;
}

export interface SubscriptionDisplayFields {
  displayTitle?: string;
  displayTarget?: string;
}

export interface SubscriptionChargeFields {
  displayConvenienceFee?: string;
  displayExpectedTotal?: string;
}

export type ConvenienceFeeLookup = (
  kind: FeeKind,
  billerId: string | null,
) => Promise<number> | number;

const s = (v: unknown): string => String(v ?? "").trim();

function paramsOf(raw: unknown): SubscriptionBillerParams {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as SubscriptionBillerParams)
    : {};
}

function identifierFor(kind: string, p: SubscriptionBillerParams): string {
  switch (kind) {
    case "cable":
      return s(p.smartcardNumber);
    case "electricity":
      return s(p.meterNumber);
    case "airtime":
    case "data":
      return s(p.phoneNumber);
    default:
      return "";
  }
}

export function subscriptionDisplayTarget(row: SubscriptionDisplaySource): string {
  const kind = s(row.billerKind).toLowerCase();
  if (!kind) return "";
  const p = paramsOf(row.billerParams);

  const identifier = formatCustomerIdentifier(kind, identifierFor(kind, p));

  let title: string;
  switch (kind) {
    case "cable":
      title = sanitizeProductTitle(`${s(p.provider)} ${s(p.planName)}`.trim());
      break;
    case "electricity": {
      const type = s(p.meterType);
      title = sanitizeProductTitle(
        `${s(p.provider)} electricity${type ? ` (${type})` : ""}`.trim(),
      );
      break;
    }
    case "airtime":
    case "data":
      title = sanitizeProductTitle(`${s(p.network)} ${kind}`.trim());
      break;
    default:
      return "";
  }

  if (title && identifier) return `${title} · ${identifier}`;
  return title || identifier;
}

export function subscriptionDisplayFields(
  row: SubscriptionDisplaySource,
): SubscriptionDisplayFields {
  const out: SubscriptionDisplayFields = {};

  const name = s(row.name);
  const cleanName = sanitizeProductTitle(name);
  if (cleanName && cleanName !== name) out.displayTitle = cleanName;

  const target = subscriptionDisplayTarget(row);
  if (target) out.displayTarget = target;

  return out;
}

export function subscriptionFeeKind(row: SubscriptionDisplaySource): FeeKind | null {
  const kind = s(row.billerKind).toLowerCase();
  if (kind === "cable") return "cable";
  if (kind === "electricity") return "electricity";
  return null;
}

export function subscriptionFeeBillerId(row: SubscriptionDisplaySource): string {
  return s(paramsOf(row.billerParams).provider);
}

function money(naira: number): string {
  return (Math.round(naira * 100) / 100).toFixed(2);
}

export function subscriptionChargeFields(
  row: SubscriptionDisplaySource,
  fee: number,
): SubscriptionChargeFields {
  if (!subscriptionFeeKind(row)) return {};
  if (!Number.isFinite(fee) || fee <= 0) return {};

  const base = Number(row.amount);
  if (!Number.isFinite(base) || base <= 0) return {};

  return { displayConvenienceFee: money(fee), displayExpectedTotal: money(base + fee) };
}

export function withSubscriptionDisplay<T extends SubscriptionDisplaySource>(
  rows: readonly T[],
): (T & SubscriptionDisplayFields)[] {
  return rows.map((row) => {
    try {
      const extra = subscriptionDisplayFields(row);
      return Object.keys(extra).length ? { ...row, ...extra } : row;
    } catch (err: any) {
      console.warn(`[Subscriptions] display serialisation failed, serving raw row: ${err?.message}`);
      return row;
    }
  });
}

export async function withSubscriptionDisplayAndCharge<T extends SubscriptionDisplaySource>(
  rows: readonly T[],
  convenienceFeeFor: ConvenienceFeeLookup,
): Promise<(T & SubscriptionDisplayFields & SubscriptionChargeFields)[]> {
  const withDisplay = withSubscriptionDisplay(rows);

  const cache = new Map<string, number>();

  const feeFor = async (row: SubscriptionDisplaySource): Promise<number> => {
    const kind = subscriptionFeeKind(row);
    if (!kind) return 0;
    const billerId = subscriptionFeeBillerId(row);
    const key = `${kind}:${billerId.toLowerCase()}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const fee = Number(await convenienceFeeFor(kind, billerId || null));
    const safe = Number.isFinite(fee) && fee > 0 ? fee : 0;
    cache.set(key, safe);
    return safe;
  };

  const out: (T & SubscriptionDisplayFields & SubscriptionChargeFields)[] = [];
  for (const row of withDisplay) {
    try {
      const charge = subscriptionChargeFields(row, await feeFor(row));
      out.push(Object.keys(charge).length ? { ...row, ...charge } : row);
    } catch (err: any) {
      console.warn(
        `[Subscriptions] charge serialisation failed, serving row without the breakdown: ${err?.message}`,
      );
      out.push(row);
    }
  }
  return out;
}
