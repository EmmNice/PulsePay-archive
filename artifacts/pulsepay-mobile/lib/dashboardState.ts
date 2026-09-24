export interface QueryFacts {
  hasData: boolean;
  isPending: boolean;
  isError: boolean;
}

export function shouldShowDashboardSkeleton(input: {
  wallet: QueryFacts;
  transactions: QueryFacts;
  account: QueryFacts;
  hydrated?: boolean;
  waitedPastBudget?: boolean;
}): boolean {
  return shouldHoldForOnePaint({
    sections: [input.wallet, input.transactions, input.account],
    hydrated: input.hydrated,
    waitedPastBudget: input.waitedPastBudget,
  });
}

export function shouldHoldForOnePaint(input: {
  sections: readonly QueryFacts[];
  hydrated?: boolean;
  waitedPastBudget?: boolean;
}): boolean {
  if (input.hydrated) return false;
  if (input.waitedPastBudget) return false;
  return input.sections.some((q) => q.isPending);
}

export const REVEAL_BUDGET_MS = 2500;

export function combineAccountFacts(status: QueryFacts, account: QueryFacts): QueryFacts {
  return {
    hasData: status.hasData && account.hasData,
    isPending: status.isPending || account.isPending,
    isError: status.isError || account.isError,
  };
}

export function shouldReserveBannerSlot(input: { isPending: boolean; bannerCount: number }): boolean {
  return input.isPending || input.bannerCount > 0;
}

export type BalanceDisplay =
  | { kind: 'pending' }
  | { kind: 'amount'; amount: number; stale: boolean }
  | { kind: 'unavailable' };

export function resolveBalance(input: {
  balance: string | number | null | undefined;
  isPending: boolean;
  isError: boolean;
  hydratedFromDisk: boolean;
  revalidating: boolean;
}): BalanceDisplay {
  const parsed =
    typeof input.balance === 'number'
      ? input.balance
      : typeof input.balance === 'string' && input.balance.trim() !== ''
        ? Number(input.balance)
        : NaN;
  const hasNumber = Number.isFinite(parsed);

  if (hasNumber) {
    return {
      kind: 'amount',
      amount: parsed,
      stale: input.hydratedFromDisk && input.revalidating,
    };
  }

  if (input.isError) return { kind: 'unavailable' };
  if (input.isPending) return { kind: 'pending' };

  return { kind: 'unavailable' };
}

export function describeCacheAge(ageMs: number | null | undefined): string | null {
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 0) return null;

  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return null;
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;

  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function live(intervalMs: number): {
  refetchInterval: number | false;
  refetchIntervalInBackground?: false;
} {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return { refetchInterval: false };
  return { refetchInterval: intervalMs, refetchIntervalInBackground: false };
}
