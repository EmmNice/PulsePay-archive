/**
 * The convenience fee the server will add to a cable or electricity bill.
 *
 * DISPLAY ONLY, and the distinction matters: the client posts the BASE amount and the
 * server adds the fee itself from the same control. A client that sent the total would be
 * charged the fee twice. See lib/utilityFee.ts for the arithmetic and the bug that made
 * this necessary.
 *
 * ## Why `null` is a first-class answer
 *
 * `undefined` while loading, `null` when the fee could not be read, a number when it is
 * known. Callers must not collapse `null` to `0`: the server adds the fee regardless of
 * whether this request succeeded, so treating "unknown" as "none" would display a total
 * lower than the debit — the exact defect this whole change removes. `canQuoteTotal`
 * exists so that collapsing is a deliberate act rather than an accident.
 */
import { useQuery } from '@tanstack/react-query';

import { api } from '@/lib/api';

/** Per biller, so switching provider refetches rather than reusing another biller's fee. */
export const utilityFeeKey = (kind: string, biller: string) =>
  ['utility-fee', kind, biller] as const;

interface UtilityFeeResponse {
  fee?: unknown;
}

export interface UtilityFeeState {
  /** Naira, or null when it could not be read. Never guessed. */
  fee: number | null;
  /** True while the first read is in flight — callers should not quote a total yet. */
  loading: boolean;
  /** The read failed. The screen should say so rather than show a total. */
  unavailable: boolean;
  refetch: () => void;
}

/**
 * The fee for ONE biller.
 *
 * Takes the biller because the fee is per biller now — DSTV can carry ₦200 while
 * electricity carries nothing. A hook that fetched "the utility fee" would have to pick
 * one, and picking wrong means the screen states a total the ledger will not honour.
 *
 * `biller` may be null while the customer has not chosen one yet; the query simply does
 * not run, and `loading` stays true so no total is quoted.
 */
export function useUtilityFee(
  kind: 'cable' | 'electricity',
  biller: string | null | undefined,
): UtilityFeeState {
  const query = useQuery({
    queryKey: utilityFeeKey(kind, biller ?? ''),
    enabled: !!biller,
    queryFn: async (): Promise<number | null> => {
      const res = await api.get<UtilityFeeResponse>(
        `/api/bills/utility-fee?kind=${encodeURIComponent(kind)}&biller=${encodeURIComponent(biller ?? '')}`,
      );
      const fee = typeof res?.fee === 'number' && Number.isFinite(res.fee) ? res.fee : null;
      /*
       * A malformed body is a failure, not a zero. An older or proxied server answering
       * `{}` must not be read as "no fee" — see the note on null above.
       */
      return fee !== null && fee >= 0 ? fee : null;
    },
    /*
     * Sixty seconds, matching the endpoint's own Cache-Control. The fee changes when an
     * operator edits a control; a customer seeing a minute-old value is not a correctness
     * problem because the server recomputes at debit time, and the sheet refetches on
     * mount.
     */
    staleTime: 60_000,
    /*
     * Retried, unlike `useDiscountRules` which is `retry: false`.
     *
     * That difference is deliberate. A missing discount costs a decoration; a missing fee
     * blocks the confirm button, so it is worth two more attempts before telling a
     * customer they cannot pay.
     */
    retry: 2,
  });

  /*
   * With no biller chosen there is nothing to fetch and nothing to report. `loading`
   * rather than `unavailable`, so the sheet withholds a total instead of showing an error
   * for a question that was never asked.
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
