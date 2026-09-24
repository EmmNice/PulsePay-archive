export interface UtilityCharge {
  base: number;
  fee: number;
  total: number;
}

function toKobo(naira: number): number {
  return Math.round(naira * 100);
}

export function utilityCharge(base: number, fee: number | null | undefined): UtilityCharge {
  const safeBase = Number.isFinite(base) && base > 0 ? base : 0;
  const safeFee = typeof fee === "number" && Number.isFinite(fee) && fee > 0 ? fee : 0;
  const total = (toKobo(safeBase) + toKobo(safeFee)) / 100;
  return { base: safeBase, fee: safeFee, total };
}

export function canQuoteTotal(fee: number | null | undefined): fee is number {
  return typeof fee === "number" && Number.isFinite(fee) && fee >= 0;
}

export function utilityFeeRows(
  charge: UtilityCharge,
  labels: { base: string; fee?: string; total?: string },
): Array<{ label: string; value: string; muted?: boolean; strong?: boolean }> {
  const naira = (n: number) =>
    `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  return [
    { label: labels.base, value: naira(charge.base) },
    {
      label: labels.fee ?? "Service fee",
      value: charge.fee > 0 ? naira(charge.fee) : "Free",
      muted: charge.fee === 0,
    },
    { label: labels.total ?? "Total payable", value: naira(charge.total), strong: true },
  ];
}
