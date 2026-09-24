import { useQuery } from '@tanstack/react-query';

import { api } from '@/lib/api';

export interface CataloguePackage {
  itemId: string;
  planName: string;
  label: string;
  displayName?: string;
  amount: number;
}

export function packageName(pkg: Pick<CataloguePackage, 'displayName' | 'label' | 'planName'>): string {
  return pkg.displayName?.trim() || pkg.label?.trim() || pkg.planName;
}

export interface CatalogueBiller {
  billerId: string;
  id: string;
  name: string;
  packages: CataloguePackage[];
  amountIsUserEntered: boolean;
  customerIdField: string | null;
}

export interface BillerCatalogue {
  kind: 'cable' | 'electricity';
  billers: CatalogueBiller[];
  source: 'provider' | 'cache';
  fetchedAt: string;
}

export interface BillerCatalogueState {
  catalogue: BillerCatalogue | null;
  loading: boolean;
  unavailable: boolean;
  refetch: () => void;
  packagesFor: (billerId: string | null | undefined) => CataloguePackage[];
}

export function useBillerCatalogue(kind: 'cable' | 'electricity'): BillerCatalogueState {
  const query = useQuery({
    queryKey: ['bills-catalogue', kind] as const,
    queryFn: () => api.get<BillerCatalogue>(`/api/bills/catalogue?kind=${kind}`),
    staleTime: 5 * 60_000,
    retry: 2,
  });

  const catalogue = query.data ?? null;

  return {
    catalogue,
    loading: query.isPending,
    unavailable: !query.isPending && (query.isError || !catalogue),
    refetch: () => void query.refetch(),
    packagesFor: (billerId) => {
      if (!billerId || !catalogue) return [];
      const biller = catalogue.billers.find(
        (b) => b.id.toLowerCase() === billerId.toLowerCase(),
      );
      return biller?.packages ?? [];
    },
  };
}
