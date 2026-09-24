import { describe, it, expect } from 'vitest';

import {
  combineAccountFacts,
  describeCacheAge,
  resolveBalance,
  REVEAL_BUDGET_MS,
  shouldReserveBannerSlot,
  shouldShowDashboardSkeleton,
} from '../dashboardState';

const pending = { hasData: false, isPending: true, isError: false };
const loaded = { hasData: true, isPending: false, isError: false };
const failed = { hasData: false, isPending: false, isError: true };

describe('when to draw the skeleton', () => {
  const cold = { wallet: pending, transactions: pending, account: pending };

  it('draws it on a genuinely cold start', () => {
    expect(shouldShowDashboardSkeleton(cold)).toBe(true);
  });

  it('KEEPS it up until every piece has answered', () => {
    expect(shouldShowDashboardSkeleton({ ...cold, wallet: loaded })).toBe(true);
    expect(shouldShowDashboardSkeleton({ ...cold, transactions: loaded })).toBe(true);
    expect(shouldShowDashboardSkeleton({ ...cold, account: loaded })).toBe(true);
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: pending }),
    ).toBe(true);
  });

  it('lifts it the moment the last piece answers', () => {
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: loaded }),
    ).toBe(false);
  });

  it('waits for the account number, because the card must not change its mind', () => {
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: pending }),
    ).toBe(true);
  });

  it('never covers figures restored from disk', () => {
    expect(shouldShowDashboardSkeleton({ ...cold, hydrated: true })).toBe(false);
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: pending, account: pending, hydrated: true }),
    ).toBe(false);
  });

  it('stops waiting once the reveal budget is spent', () => {
    expect(shouldShowDashboardSkeleton({ ...cold, waitedPastBudget: true })).toBe(false);
    expect(REVEAL_BUDGET_MS).toBeLessThanOrEqual(3000);
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: loaded }),
    ).toBe(false);
  });

  it('does not flash back during a refresh', () => {
    const refetching = { hasData: true, isPending: false, isError: false };
    expect(
      shouldShowDashboardSkeleton({ wallet: refetching, transactions: refetching, account: refetching }),
    ).toBe(false);
  });

  it('stops drawing it once the requests have failed', () => {
    expect(shouldShowDashboardSkeleton({ wallet: failed, transactions: failed, account: failed })).toBe(false);
    expect(shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: failed })).toBe(false);
  });
});

describe('the account number is one answer, not two', () => {
  it('is only settled when both halves have spoken', () => {
    expect(combineAccountFacts(loaded, pending).isPending).toBe(true);
    expect(combineAccountFacts(pending, loaded).isPending).toBe(true);
    expect(combineAccountFacts(loaded, loaded)).toEqual({
      hasData: true,
      isPending: false,
      isError: false,
    });
  });

  it('treats a missing account number as an answer, not as a wait', () => {
    expect(combineAccountFacts(loaded, failed).isPending).toBe(false);
  });
});

describe('holding the promo banner slot', () => {
  it('reserves it while the answer is outstanding', () => {
    expect(shouldReserveBannerSlot({ isPending: true, bannerCount: 0 })).toBe(true);
  });

  it('reserves it when a campaign really is about to be drawn', () => {
    expect(shouldReserveBannerSlot({ isPending: false, bannerCount: 1 })).toBe(true);
  });

  it('reserves NOTHING when there is no campaign — the common case, and the one that shifted', () => {
    expect(shouldReserveBannerSlot({ isPending: false, bannerCount: 0 })).toBe(false);
  });
});

describe('the balance is one of three things, never a fabricated zero', () => {
  const base = { isPending: false, isError: false, hydratedFromDisk: false, revalidating: false };

  it('states a known amount', () => {
    expect(resolveBalance({ ...base, balance: 19_000 })).toEqual({
      kind: 'amount',
      amount: 19_000,
      stale: false,
    });
  });

  it('accepts the numeric STRING the API actually sends', () => {
    expect(resolveBalance({ ...base, balance: '19000.00' })).toMatchObject({
      kind: 'amount',
      amount: 19_000,
    });
  });

  it('reports UNAVAILABLE, not zero, when the request failed', () => {
    expect(resolveBalance({ ...base, balance: undefined, isError: true })).toEqual({
      kind: 'unavailable',
    });
  });

  it('reports unavailable for a response that carried no balance', () => {
    expect(resolveBalance({ ...base, balance: undefined })).toEqual({ kind: 'unavailable' });
    expect(resolveBalance({ ...base, balance: null })).toEqual({ kind: 'unavailable' });
  });

  it('never turns unparseable input into zero', () => {
    for (const balance of ['', '   ', 'N/A', 'null']) {
      expect(resolveBalance({ ...base, balance }).kind).toBe('unavailable');
    }
  });

  it('prefers unavailable over pending when a request has already failed', () => {
    expect(
      resolveBalance({ ...base, balance: undefined, isPending: true, isError: true }),
    ).toEqual({ kind: 'unavailable' });
  });

  it('is pending only while a first load is genuinely outstanding', () => {
    expect(resolveBalance({ ...base, balance: undefined, isPending: true })).toEqual({
      kind: 'pending',
    });
  });

  it('keeps a real zero balance', () => {
    expect(resolveBalance({ ...base, balance: 0 })).toMatchObject({ kind: 'amount', amount: 0 });
    expect(resolveBalance({ ...base, balance: '0.00' })).toMatchObject({ kind: 'amount', amount: 0 });
  });
});

describe('a remembered balance says so, until it is confirmed', () => {
  const hydrated = { balance: 19_000, isPending: false, isError: false, hydratedFromDisk: true };

  it('is stale while the confirming refetch is outstanding', () => {
    expect(resolveBalance({ ...hydrated, revalidating: true })).toMatchObject({ stale: true });
  });

  it('stops being stale once the refetch lands, even if the figure did not change', () => {
    expect(resolveBalance({ ...hydrated, revalidating: false })).toMatchObject({ stale: false });
  });

  it('is never stale when the value came from this session', () => {
    expect(
      resolveBalance({ ...hydrated, hydratedFromDisk: false, revalidating: true }),
    ).toMatchObject({ stale: false });
  });
});

describe('describing how old a remembered figure is', () => {
  it('says nothing under a minute', () => {
    expect(describeCacheAge(0)).toBeNull();
    expect(describeCacheAge(59_000)).toBeNull();
  });

  it.each([
    [60_000, '1 minute ago'],
    [120_000, '2 minutes ago'],
    [59 * 60_000, '59 minutes ago'],
    [60 * 60_000, '1 hour ago'],
    [3 * 60 * 60_000, '3 hours ago'],
    [24 * 60 * 60_000, '1 day ago'],
    [50 * 60 * 60_000, '2 days ago'],
  ])('%dms → %s', (ms, expected) => {
    expect(describeCacheAge(ms)).toBe(expected);
  });

  it('says nothing for an absent or impossible age', () => {
    expect(describeCacheAge(null)).toBeNull();
    expect(describeCacheAge(undefined)).toBeNull();
    expect(describeCacheAge(-1000)).toBeNull();
    expect(describeCacheAge(NaN)).toBeNull();
  });

  it('is coarse on purpose', () => {
    expect(describeCacheAge(2 * 60 * 60_000 + 14 * 60_000)).toBe('2 hours ago');
  });
});
