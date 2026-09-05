/**
 * One paint decision for the dashboard, and an honest balance.
 *
 * ## The two bugs behind this module
 *
 * **"Components load in pieces."** The screen had four independent loading branches — a grey
 * box on `walletQ.isLoading`, five bars on `txQ.isLoading`, a banner that rendered null then
 * injected 150px, and an account number that appeared inside an already-drawn card two round
 * trips later. Four reveals at four different moments, of requests that were already
 * concurrent. `shouldShowDashboardSkeleton` replaces all four with one.
 *
 * **₦0.00 presented as fact.** The card was handed `walletQ.data?.balance ?? 0`, so a failed
 * wallet request rendered an empty wallet. To a customer with money, on a bad connection, that
 * is indistinguishable from having been emptied. "We could not load this" and "you have
 * nothing" are opposite claims and the screen could only say the second.
 */
import { describe, it, expect } from 'vitest';

import {
  describeCacheAge,
  resolveBalance,
  shouldShowDashboardSkeleton,
} from '../dashboardState';

const pending = { hasData: false, isPending: true, isError: false };
const loaded = { hasData: true, isPending: false, isError: false };
const failed = { hasData: false, isPending: false, isError: true };

describe('when to draw the skeleton', () => {
  it('draws it on a genuinely cold start', () => {
    expect(shouldShowDashboardSkeleton({ wallet: pending, transactions: pending })).toBe(true);
  });

  it('does NOT draw it once anything real is available', () => {
    /*
     * The hydration case, and the whole point of persisting the cache: a returning customer
     * should essentially never see this skeleton, because the disk snapshot already put a
     * balance on screen.
     */
    expect(shouldShowDashboardSkeleton({ wallet: loaded, transactions: pending })).toBe(false);
    expect(shouldShowDashboardSkeleton({ wallet: pending, transactions: loaded })).toBe(false);
  });

  it('does not flash back during a refresh', () => {
    /*
     * Pull-to-refresh sets `isFetching`, not `isPending`, and data is still held — so a rule
     * written against "is a request in flight" would blank the whole screen every time the
     * customer pulled down. That is the four-branch bug in one expression.
     */
    const refetching = { hasData: true, isPending: false, isError: false };
    expect(shouldShowDashboardSkeleton({ wallet: refetching, transactions: refetching })).toBe(false);
  });

  it('stops drawing it once the requests have failed', () => {
    /*
     * A failed wallet with nothing cached must reach the CARD, which can say "unavailable"
     * and offer a retry. A skeleton cannot say anything, so leaving it up would be a
     * permanent fake-loading screen — the "empty black boxes for several seconds" made
     * infinite.
     */
    expect(shouldShowDashboardSkeleton({ wallet: failed, transactions: failed })).toBe(false);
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
    /*
     * `/api/wallet` serialises a Postgres `numeric`, so this arrives as "19000.00" despite the
     * type once claiming `number`. That exact mismatch previously hid the missing thousands
     * separators on this card.
     */
    expect(resolveBalance({ ...base, balance: '19000.00' })).toMatchObject({
      kind: 'amount',
      amount: 19_000,
    });
  });

  it('reports UNAVAILABLE, not zero, when the request failed', () => {
    // The headline assertion of this file.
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
    /*
     * Order matters. Checking `isPending` first would leave a permanent placeholder on a
     * request that is never coming back.
     */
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
    // An empty wallet is a fact when the server says so. Only an INVENTED zero is the bug.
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
    /*
     * The right behaviour: the number has now been CONFIRMED. Continuing to label it because it
     * originally came from disk would be a permanent disclaimer on a verified figure.
     */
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
    /*
     * No claim rather than "0 minutes ago". It is about to be confirmed anyway, and a label
     * that appears for one second is noise on the screen's most important number.
     */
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
    /*
     * "2 hours ago" and "2 hours 14 minutes ago" carry the same meaning, and the second invites
     * the customer to read precision into a figure that is by definition unconfirmed.
     */
    expect(describeCacheAge(2 * 60 * 60_000 + 14 * 60_000)).toBe('2 hours ago');
  });
});
