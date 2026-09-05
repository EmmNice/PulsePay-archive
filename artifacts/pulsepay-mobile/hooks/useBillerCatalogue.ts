/**
 * The cable / electricity catalogue, from the server.
 *
 * Replaces the hardcoded `PACKAGES` map in app/cable.tsx. That map disagreed with the web
 * client about nearly every price — DSTV Compact was ₦9,000 here and ₦12,500 there — and
 * nothing validated either against the provider, so at least one of them was wrong for
 * every package. The prices now come from 9PSB via `GET /api/bills/catalogue`, and the
 * purchase route prices the debit from the same source, so the screen and the ledger cannot
 * disagree.
 *
 * ## `null` is a real answer
 *
 * The server answers 503 when it can neither reach the provider nor find a cached
 * catalogue, and there is deliberately no hardcoded fallback anywhere — that was the bug.
 * So a screen must be able to render "packages unavailable" rather than quietly showing a
 * list it invented.
 */
import { useQuery } from '@tanstack/react-query';

import { api } from '@/lib/api';

export interface CataloguePackage {
  itemId: string;
  /** The wire value and the React key. A slug — never show this to a customer. */
  planName: string;
  /** The provider's name verbatim, price included: "DStv Yanga - N6,000". */
  label: string;
  /**
   * What to SHOW: the label with its redundant trailing price removed, "DStv Yanga".
   * Computed by the server (`packageDisplayName`), so both clients read identically.
   *
   * Optional because a catalogue persisted before the field existed does not carry it. Use
   * `packageName()` below rather than reading it directly, so the fallback is in one place.
   */
  displayName?: string;
  amount: number;
}

/**
 * The name to put in front of a customer.
 *
 * Exists because the checkout sheet showed `planName` — so a customer reviewing a ₦20,750
 * payment read `Product: DStv · dstv-compact-showmax-n20-750`, a database key on the last
 * screen before a debit. Routing every display through one function is what stops the slug
 * reappearing somewhere else.
 *
 * Falls back through `displayName → label → planName`: an old cached catalogue still reads
 * well, and even the worst case renders something rather than blank.
 */
export function packageName(pkg: Pick<CataloguePackage, 'displayName' | 'label' | 'planName'>): string {
  return pkg.displayName?.trim() || pkg.label?.trim() || pkg.planName;
}

export interface CatalogueBiller {
  billerId: string;
  id: string;
  name: string;
  packages: CataloguePackage[];
  /** True when the customer types an amount instead of picking a package. */
  amountIsUserEntered: boolean;
  customerIdField: string | null;
}

export interface BillerCatalogue {
  kind: 'cable' | 'electricity';
  billers: CatalogueBiller[];
  /** `cache` means the provider was unreachable and this is the last good copy. */
  source: 'provider' | 'cache';
  fetchedAt: string;
}

export interface BillerCatalogueState {
  catalogue: BillerCatalogue | null;
  loading: boolean;
  unavailable: boolean;
  refetch: () => void;
  /** Packages for one biller id, or an empty list. Never invented. */
  packagesFor: (billerId: string | null | undefined) => CataloguePackage[];
}

export function useBillerCatalogue(kind: 'cable' | 'electricity'): BillerCatalogueState {
  const query = useQuery({
    queryKey: ['bills-catalogue', kind] as const,
    queryFn: () => api.get<BillerCatalogue>(`/api/bills/catalogue?kind=${kind}`),
    /*
     * Five minutes, matching the endpoint's own Cache-Control. The server holds a six-hour
     * copy behind that, so this is about not re-fetching between screens rather than about
     * how fresh the prices are.
     */
    staleTime: 5 * 60_000,
    /*
     * Retried, because the alternative to a catalogue is a screen with no packages on it.
     * `useDiscountRules` is `retry: false` because a missing discount costs a decoration;
     * this costs the entire product list.
     */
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
