import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { DiscountRules } from '@workspace/money-rules';

export function useDiscountRules(): DiscountRules {
  const query = useQuery({
    queryKey: ['biller-discounts'],
    queryFn: () => api.get<{ rules: DiscountRules }>('/api/billers/discounts'),
    staleTime: 60 * 60 * 1000,
    retry: false,
  });
  return query.data?.rules ?? {};
}
