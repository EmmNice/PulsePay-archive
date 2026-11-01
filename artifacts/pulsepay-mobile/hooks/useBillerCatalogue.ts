import { useQuery } from '@tanstack/react-query';

import { api } from '@/lib/api';
import { isPackagePurchasable } from '@/lib/packageAvailability';

export interface CataloguePackage {
  itemId: string;
  planName: string;
  label: string;
  displayName?: string;
  amount: number;
}

/**
 * A package as it appears in `productsAll`, including ones that cannot be bought. Unlike
 * `CataloguePackage`, `amount` may be null and `purchasable` false, so the screen can show an
 * unavailable bouquet greyed out with a reason.
 */
export interface CatalogueListing {
  planName: string;
  label?: string;
  displayName?: string;
  description?: string | null;
  amount: number | null;
  isFeatured?: boolean;
  purchasable?: boolean;
  unavailableReason?: string | null;
}

export function packageName(pkg: Pick<CataloguePackage, 'displayName' | 'label' | 'planName'>): string {
  return pkg.displayName?.trim() || pkg.label?.trim() || pkg.planName;
}

export interface CatalogueBiller {
  billerId: string;
  id: string;
  name: string;
  packages: CataloguePackage[];
  /** Every product, priced or not. Absent on older server builds, hence optional. */
  productsAll?: CatalogueListing[];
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
  /**
   * Every product for a biller, purchasable or not, priced ones first. Falls back to the purchasable
   * list when an older server sends no `productsAll`.
   */
  listingsFor: (billerId: string | null | undefined) => CatalogueListing[];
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
    packagesFor: (billerId) => billerFor(billerId)?.packages ?? [],
    listingsFor: (billerId) => {
      const biller = billerFor(billerId);
      if (!biller) return [];
      const all = biller.productsAll;
      if (!all?.length) return biller.packages as unknown as CatalogueListing[];

      /*
       * Buyable first, then unavailable, each group in the server's order (featured first).
       */
      const buyable = all.filter((p) => isPackagePurchasable(p));
      const rest = all.filter((p) => !isPackagePurchasable(p));
      return [...buyable, ...rest];
    },
  };

  function billerFor(billerId: string | null | undefined): CatalogueBiller | null {
    if (!billerId || !catalogue) return null;
    return (
      catalogue.billers.find((b) => b.id.toLowerCase() === billerId.toLowerCase()) ?? null
    );
  }
}
