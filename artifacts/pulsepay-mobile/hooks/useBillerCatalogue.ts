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
 * A package as it appears in `productsAll` — including the ones that cannot be bought.
 *
 * `amount` is nullable here and `purchasable` may be false, which is exactly the difference from
 * `CataloguePackage`. The screen needs these so an unavailable bouquet can be shown greyed out with a
 * reason instead of silently disappearing from the list.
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
   * Every product for a biller, purchasable or not, priced ones first.
   *
   * Falls back to the purchasable list when the server sends no `productsAll`, so an older build
   * degrades to the previous behaviour rather than showing an empty screen.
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
       * Buyable first, unavailable after, each group keeping the server's order — which already puts
       * featured products first. Interleaving them by name would scatter dead rows through the list a
       * customer is trying to choose from.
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
