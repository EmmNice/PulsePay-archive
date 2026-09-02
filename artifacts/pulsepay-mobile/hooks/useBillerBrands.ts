import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api } from '@/lib/api';
import { indexBrands, type RemoteBillerBrand } from '@/lib/billerLogos';

/**
 * The remote biller catalogue, indexed for lookup.
 *
 * ## Why the failure mode is "return an empty index"
 *
 * Every consumer of this hook is a payment screen that already renders correctly
 * without it. So there is no loading state to surface and no error to show: an
 * empty index means `ProviderMark` draws the tile it always drew. A spinner or an
 * error banner over a decoration would be strictly worse than silence.
 *
 * `retry: false` for the same reason — three retries of a request whose failure
 * costs a logo is bandwidth spent on a Nigerian mobile connection for no visible
 * gain.
 *
 * The catalogue is fifteen rows that change when an operator corrects a brand, so
 * an hour of staleness is generous and the server also sets a ten-minute cache
 * header. Between the two, four screens mounting this share effectively one
 * request per session.
 */
export function useBillerBrands() {
  const query = useQuery<{ brands: RemoteBillerBrand[] }>({
    queryKey: ['biller-brands'],
    queryFn: () => api.get<{ brands: RemoteBillerBrand[] }>('/api/billers/brands'),
    staleTime: 60 * 60 * 1000,
    retry: false,
  });

  // Memoised on the payload: rebuilding the map on every render would rebuild it
  // for every tile on a screen that draws up to nine of them.
  return useMemo(() => indexBrands(query.data?.brands), [query.data]);
}
