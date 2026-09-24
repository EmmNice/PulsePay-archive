import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api } from '@/lib/api';
import { indexBrands, type RemoteBillerBrand } from '@/lib/billerLogos';

export function useBillerBrands() {
  const query = useQuery<{ brands: RemoteBillerBrand[] }>({
    queryKey: ['biller-brands'],
    queryFn: () => api.get<{ brands: RemoteBillerBrand[] }>('/api/billers/brands'),
    staleTime: 60 * 60 * 1000,
    retry: false,
  });

  return useMemo(() => indexBrands(query.data?.brands), [query.data]);
}
