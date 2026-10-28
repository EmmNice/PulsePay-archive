import { useQuery } from "@tanstack/react-query";
import { formatNaira } from "@/lib/format";
import { FEES } from "./content";

/** Shape of GET /api/pricing/public (artifacts/api-server/src/publicPricing.ts). */
export interface PublicFeeSchedule {
  currency: "NGN";
  bankTransfer: {
    minimumAmount: number;
    brackets: Array<{ label: string; minAmount: number; maxAmount: number | null; fee: number }>;
    flatFee: number | null;
  };
  pulsepayTransfer:
    | { mode: "free" }
    | { mode: "allowance"; freePerDay: number; feeAfterAllowance: number; reset: string };
  deposit: { fee: number; type: "none" | "flat" | "percentage"; percentage: number | null; cap: number | null };
  bills: { convenienceFeeEnabled: boolean };
  cards: {
    usd: { issuanceUsd: number; maintenanceUsd: number; maintenanceEveryDays: number };
    ngn: { issuanceNgn: number; maintenance: 0 };
  };
  updatedAt: string;
}

export function usePublicPricing() {
  return useQuery<PublicFeeSchedule>({
    queryKey: ["/api/pricing/public"],
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
}

const naira = (n: number) => formatNaira(n, { kobo: n % 1 !== 0 });
const usd = (n: number) => `$${n.toFixed(n % 1 === 0 ? 0 : 2)}`;

/** The bank-transfer fee for an amount, using the same bracket rule the server applies. */
export function bankTransferFee(schedule: PublicFeeSchedule, amount: number): number | null {
  const { brackets, minimumAmount } = schedule.bankTransfer;
  if (!(amount >= minimumAmount)) return null;
  const hit = [...brackets]
    .sort((a, b) => a.minAmount - b.minAmount)
    .find((b) => amount >= b.minAmount && (b.maxAmount === null || amount <= b.maxAmount));
  return hit ? hit.fee : null;
}

export interface FeeRow {
  label: string;
  value: string;
}

/** The fee table, as words. Every value comes from the schedule; nothing is assumed. */
export function feeRows(s: PublicFeeSchedule): FeeRow[] {
  const w = FEES.words;
  const fees = s.bankTransfer.brackets.map((b) => b.fee);
  const bank =
    s.bankTransfer.flatFee !== null
      ? s.bankTransfer.flatFee === 0
        ? w.free
        : w.flat(naira(s.bankTransfer.flatFee))
      : w.from(naira(Math.min(...fees)));

  const p2p =
    s.pulsepayTransfer.mode === "free"
      ? w.free
      : s.pulsepayTransfer.feeAfterAllowance === 0
        ? w.free
        : w.allowance(s.pulsepayTransfer.freePerDay, naira(s.pulsepayTransfer.feeAfterAllowance));

  const deposit =
    s.deposit.type === "none" || (s.deposit.type === "flat" && s.deposit.fee === 0)
      ? w.free
      : s.deposit.type === "percentage"
        ? w.depositPercent(`${s.deposit.percentage}%`, s.deposit.cap !== null ? naira(s.deposit.cap) : null)
        : naira(s.deposit.fee);

  const usdCard = w.card(usd(s.cards.usd.issuanceUsd), usd(s.cards.usd.maintenanceUsd));
  const ngnCard = s.cards.ngn.issuanceNgn === 0 ? w.free : w.ngnCard(naira(s.cards.ngn.issuanceNgn));

  return [
    { label: FEES.rows.bankTransfer, value: bank },
    { label: FEES.rows.pulsepayTransfer, value: p2p },
    { label: FEES.rows.deposit, value: deposit },
    { label: FEES.rows.bills, value: s.bills.convenienceFeeEnabled ? w.convenienceFee : w.noConvenienceFee },
    { label: FEES.rows.ngnCard, value: ngnCard },
    { label: FEES.rows.usdCard, value: usdCard },
  ];
}

export { naira as formatFeeNaira };
