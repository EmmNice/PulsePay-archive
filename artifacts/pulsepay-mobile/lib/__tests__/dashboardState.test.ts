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
    /*
     * ── The behaviour this test used to assert the opposite of ─────────────────
     *
     * It read "does NOT draw it once anything real is available", and passed a loaded wallet with
     * pending transactions expecting `false`. That is precisely the reported defect: the wallet
     * lands, the gate opens, and the customer watches a balance card appear above an empty
     * "Recent activity" heading while the rest fills in behind it.
     *
     * "I want everything to come up at once" is not satisfied by removing three skeletons and
     * keeping three reveals. The gate now holds for the slowest piece, so there is one.
     *
     * The case the old rule was protecting — a returning customer whose figures are already on
     * disk — is now handled explicitly by `hydrated`, asserted below. That is a better place for
     * it: it distinguishes "we have yesterday's real data" from "one of three requests happens
     * to have won the race".
     */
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
    /*
     * The account pair was outside the gate entirely, and its reveal was the ugliest of the
     * four: not an empty box filling in, but a balance card that had already been drawn
     * replacing a "Verify" pill with a NUBAN a round trip later.
     */
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: pending }),
    ).toBe(true);
  });

  it('never covers figures restored from disk', () => {
    /*
     * The whole point of persisting the cache. A returning customer has real figures in hand;
     * putting a skeleton over them to wait for one straggling request would make the cache
     * actively harmful. Partial hydration is the case that needs this — a complete snapshot
     * leaves nothing pending anyway.
     */
    expect(shouldShowDashboardSkeleton({ ...cold, hydrated: true })).toBe(false);
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: pending, account: pending, hydrated: true }),
    ).toBe(false);
  });

  it('stops waiting once the reveal budget is spent', () => {
    /*
     * The cost of "everything at once", bounded.
     *
     * Waiting for the slowest piece is right when they are all a moment away and wrong when one
     * request has stalled — a single slow endpoint would otherwise hold a balance we already have
     * behind a grey box indefinitely, on exactly the connections where that hurts most. Every
     * piece that has not answered by then has an honest state of its own to draw, so revealing
     * early is degradation rather than a lie.
     */
    expect(shouldShowDashboardSkeleton({ ...cold, waitedPastBudget: true })).toBe(false);
    expect(REVEAL_BUDGET_MS).toBeLessThanOrEqual(3000);
    // And it is a ceiling, not a delay: nothing waits for the budget once the data is in.
    expect(
      shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: loaded }),
    ).toBe(false);
  });

  it('does not flash back during a refresh', () => {
    /*
     * Pull-to-refresh and the five-second wallet poll set `isFetching`, not `isPending`, and the
     * data is still held. A rule written against "is a request in flight" would blank the whole
     * screen every time the customer pulled down.
     */
    const refetching = { hasData: true, isPending: false, isError: false };
    expect(
      shouldShowDashboardSkeleton({ wallet: refetching, transactions: refetching, account: refetching }),
    ).toBe(false);
  });

  it('stops drawing it once the requests have failed', () => {
    /*
     * A failed wallet with nothing cached must reach the CARD, which can say "unavailable" and
     * offer a retry. A skeleton cannot say anything, so leaving it up would be a permanent
     * fake-loading screen — the "empty black boxes for several seconds" made infinite.
     *
     * This is why the gate waits for an ANSWER rather than for success. A 404 from
     * `/api/virtual-account` — a customer with no account number yet — is an answer.
     */
    expect(shouldShowDashboardSkeleton({ wallet: failed, transactions: failed, account: failed })).toBe(false);
    expect(shouldShowDashboardSkeleton({ wallet: loaded, transactions: loaded, account: failed })).toBe(false);
  });
});

describe('the account number is one answer, not two', () => {
  it('is only settled when both halves have spoken', () => {
    // One says whether there IS an account number, the other says what it is. The card cannot
    // be drawn honestly on half of that.
    expect(combineAccountFacts(loaded, pending).isPending).toBe(true);
    expect(combineAccountFacts(pending, loaded).isPending).toBe(true);
    expect(combineAccountFacts(loaded, loaded)).toEqual({
      hasData: true,
      isPending: false,
      isError: false,
    });
  });

  it('treats a missing account number as an answer, not as a wait', () => {
    // `/api/virtual-account` 404s for a customer with no NUBAN, with `retry: false`. Waiting
    // longer cannot produce one, and the card has a pill to render for exactly this.
    expect(combineAccountFacts(loaded, failed).isPending).toBe(false);
  });
});

describe('holding the promo banner slot', () => {
  it('reserves it while the answer is outstanding', () => {
    // What `PromoBanner` itself does. If the skeleton did not match, the fix would trade one
    // shift for another: no banner block in the skeleton, then 150px reserved a frame later.
    expect(shouldReserveBannerSlot({ isPending: true, bannerCount: 0 })).toBe(true);
  });

  it('reserves it when a campaign really is about to be drawn', () => {
    expect(shouldReserveBannerSlot({ isPending: false, bannerCount: 1 })).toBe(true);
  });

  it('reserves NOTHING when there is no campaign — the common case, and the one that shifted', () => {
    /*
     * Most accounts have no active banner. Previously they got the full sequence anyway: no
     * space, then 150px held open, then collapsed — shoving the quick actions and the whole
     * recent-activity list down and back up again after the balance had settled.
     */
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
