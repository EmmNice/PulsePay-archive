/**
 * The convenience fee the server will add to a cable or electricity bill.
 *
 * A port of `pulsepay-mobile/hooks/useUtilityFee.ts`, and it closes a money-honesty gap that
 * existed only on web.
 *
 * ## The gap
 *
 * The cable and electricity routes add a per-biller convenience fee server-side
 * (`computeUtilityConvenienceFee`) and debit `base + fee` in one atomic operation. Mobile has
 * fetched and displayed that fee since the per-biller work shipped. **Web never did.** Its own
 * comment in `pages/CableTV.tsx` records the arrangement without drawing the conclusion:
 *
 *   > Sent as the BASE package price. The server adds the convenience fee itself…
 *
 * So a web customer chose a ₦6,000 DStv package, saw "₦6,000" as the total, pressed pay, and was
 * debited ₦6,200. The figure on the confirm button was not the figure on the receipt. That is
 * the same class of defect as the discount that was once rendered for cable — a number on
 * screen the ledger would not honour — and it is worse, because the direction favours us.
 *
 * ## DISPLAY ONLY
 *
 * The client posts the BASE amount and the server adds the fee itself from the same control. A
 * client that sent the total would be charged the fee twice.
 *
 * ## Why `null` is a first-class answer
 *
 * `undefined` while loading, `null` when the fee could not be read, a number when it is known.
 * Callers must not collapse `null` to `0`: the server adds the fee regardless of whether this
 * request succeeded, so treating "unknown" as "none" would display a total lower than the debit
 * — the exact defect this removes. `canQuoteTotal` makes collapsing a deliberate act rather than
 * an accident.
 */
import { useQuery } from "@tanstack/react-query";

import { API_BASE } from "@/lib/queryClient";

export interface UtilityFeeState {
  /** Naira, or null when it could not be read. Never guessed. */
  fee: number | null;
  /** True while the first read is in flight — callers must not quote a total yet. */
  loading: boolean;
  /** The read failed. The screen should say so rather than show a total. */
  unavailable: boolean;
  refetch: () => void;
}

/**
 * True when a total may be stated to the customer.
 *
 * The one place `null` is allowed to become arithmetic, and it is a guard rather than a
 * fallback: it returns false for null instead of substituting zero.
 */
export function canQuoteTotal(fee: number | null): fee is number {
  return typeof fee === "number" && Number.isFinite(fee) && fee >= 0;
}

/** The total a customer will actually be debited, or null while the fee is unknown. */
export function utilityTotal(base: number, fee: number | null): number | null {
  if (!canQuoteTotal(fee)) return null;
  if (!Number.isFinite(base)) return null;
  /*
   * Summed in integer kobo, matching the server's `addKobo(toKobo(amount), toKobo(fee))`. In
   * floats, 20750 + 200.005 can land a kobo away from the figure the ledger records, and a
   * receipt that disagrees with the confirm screen by one kobo is a support ticket.
   */
  return (Math.round(base * 100) + Math.round(fee * 100)) / 100;
}

/**
 * The fee for ONE biller.
 *
 * Takes the biller because the fee is per biller — DSTV can carry ₦200 while electricity carries
 * nothing. A hook that fetched "the utility fee" would have to pick one, and picking wrong means
 * the screen states a total the ledger will not honour.
 *
 * `biller` may be null while the customer has not chosen one; the query does not run and
 * `loading` stays true, so no total is quoted.
 */
export function useUtilityFee(
  kind: "cable" | "electricity",
  biller: string | null | undefined,
): UtilityFeeState {
  const query = useQuery({
    queryKey: ["utility-fee", kind, biller ?? ""],
    enabled: !!biller,
    queryFn: async (): Promise<number | null> => {
      const res = await fetch(
        `${API_BASE}/api/bills/utility-fee?kind=${encodeURIComponent(kind)}&biller=${encodeURIComponent(biller ?? "")}`,
        { credentials: "include" },
      );
      if (!res.ok) throw new Error(`utility-fee ${res.status}`);
      const body = (await res.json()) as { fee?: unknown };
      const fee = typeof body?.fee === "number" && Number.isFinite(body.fee) ? body.fee : null;
      /*
       * A malformed body is a failure, not a zero. An older or proxied server answering `{}`
       * must not be read as "no fee".
       */
      return fee !== null && fee >= 0 ? fee : null;
    },
    /*
     * Sixty seconds, matching the endpoint's own Cache-Control. The fee changes when an operator
     * edits a control; a customer seeing a minute-old value is not a correctness problem because
     * the server recomputes at debit time.
     */
    staleTime: 60_000,
    /*
     * Retried, unlike `use-discount-rules` which is not. A missing discount costs a decoration;
     * a missing fee blocks the confirm button, so it is worth two more attempts before telling a
     * customer they cannot pay.
     */
    retry: 2,
  });

  /*
   * With no biller chosen there is nothing to fetch and nothing to report. `loading` rather than
   * `unavailable`, so the screen withholds a total instead of showing an error for a question
   * that was never asked.
   */
  if (!biller) {
    return { fee: null, loading: true, unavailable: false, refetch: () => {} };
  }

  return {
    fee: query.data ?? null,
    loading: query.isPending,
    unavailable: !query.isPending && (query.isError || query.data == null),
    refetch: () => void query.refetch(),
  };
}
