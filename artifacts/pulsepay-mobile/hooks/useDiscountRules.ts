import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { DiscountRules } from '@/lib/discountLogic';

/**
 * The admin-managed instant-discount rules, for displaying the checkout breakdown.
 *
 * Cached for an hour and shared by every bill screen under one key, so opening
 * airtime then data costs one request rather than two. `retry: false` and an empty
 * fallback: these rules only decide whether a "you saved" line is rendered, so a failed
 * fetch must degrade to showing no discount rather than blocking a purchase — and the
 * server applies the real discount regardless of what this returns.
 */
export function useDiscountRules(): DiscountRules {
  const query = useQuery({
    queryKey: ['biller-discounts'],
    queryFn: () => api.get<{ rules: DiscountRules }>('/api/billers/discounts'),
    staleTime: 60 * 60 * 1000,
    retry: false,
  });
  return query.data?.rules ?? {};
}
