import { useQuery } from "@tanstack/react-query";

import { API_BASE } from "@/lib/queryClient";

/*
 * The fee arithmetic (`canQuoteTotal`, `utilityTotal`) lives in @workspace/money-rules, shared with
 * mobile. This file only fetches it for web.
 */

export interface UtilityFeeState {
  fee: number | null;
  loading: boolean;
  unavailable: boolean;
  refetch: () => void;
}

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
      return fee !== null && fee >= 0 ? fee : null;
    },
    staleTime: 60_000,
    retry: 2,
  });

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
