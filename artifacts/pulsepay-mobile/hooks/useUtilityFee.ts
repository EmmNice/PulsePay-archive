import { useQuery } from '@tanstack/react-query';

import { api } from '@/lib/api';

export const utilityFeeKey = (kind: string, biller: string) =>
  ['utility-fee', kind, biller] as const;

interface UtilityFeeResponse {
  fee?: unknown;
}

export interface UtilityFeeState {
  fee: number | null;
  loading: boolean;
  unavailable: boolean;
  refetch: () => void;
}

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
