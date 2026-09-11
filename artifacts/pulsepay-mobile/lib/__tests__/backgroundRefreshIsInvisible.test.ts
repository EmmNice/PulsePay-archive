/**
 * The background refresh must be invisible. The spinner belongs to the pull.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported: *"the PulsePay app is refreshing automatically — I thought I told you background
 * refresh"*, with a screenshot of a screen mid-spin.
 *
 * The polling itself was doing exactly what was asked. Every mounted query re-reads the server every
 * 15 seconds; react-query keeps the previous data on screen and swaps it only when the new response
 * lands, so no list empties and nothing scrolls. That part was invisible.
 *
 * What was visible was the SPINNER. Seven screens wrote
 *
 *     <RefreshControl refreshing={someQuery.isRefetching} onRefresh={refetch} />
 *
 * and `isRefetching` is true for ANY refetch of already-loaded data: the timer, a refocus, a cache
 * invalidation after a transfer, and the customer's own pull, with nothing to tell them apart. So the
 * platform's own polling drove the platform's own progress indicator, and the app announced every
 * poll with the one animation whose entire meaning is "you asked me to reload".
 *
 * The original request was *"make the mobile and admin panel refresh in the background every 15
 * seconds … users shouldn't know so that it won't look frustrating"*. The data half shipped; the
 * "shouldn't know" half was contradicted by seven lines of JSX.
 *
 * ## Why this is a source scan
 *
 * There is no renderer in this package — React Native's Flow-typed source defeats the Vitest
 * transform, which is why every test here is a pure-module test or a source scanner. What has to hold
 * is a textual property across seven files: no `RefreshControl` may be wired to a query's fetch
 * state. That is exactly the kind of rule that comes back the next time somebody adds a screen by
 * copying an existing one, and it is invisible in review because the line looks idiomatic.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { live } from '../dashboardState';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * Comments stripped before matching, and LINE comments first.
 *
 * Mandatory here: every file in this change carries a docblock quoting the very expression it
 * forbids — `refreshing={isRefetching}` — so a scan that kept comments would find the string it is
 * looking for in the explanation of why it is gone.
 *
 * Line comments before block comments, because a line comment containing `/*`-like text would
 * otherwise open a phantom block. That ordering bug has bitten this suite before.
 */
const codeOnly = (source: string): string =>
  source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * Every screen with a pull-to-refresh control.
 *
 * Listed explicitly rather than globbed, so adding a screen to the app does not silently add it to
 * this list with no assertion — and so the count itself is a fact this file states.
 */
const SCREENS = [
  'app/(tabs)/index.tsx',
  'app/(tabs)/cards.tsx',
  'app/(tabs)/money.tsx',
  'app/support/index.tsx',
  'app/support/tickets.tsx',
  'app/subscriptions.tsx',
  'app/transactions.tsx',
  'app/notifications.tsx',
] as const;

describe('no refresh indicator is driven by a query fetch state', () => {
  for (const screen of SCREENS) {
    it(`${screen} does not bind a spinner to isRefetching`, () => {
      const code = codeOnly(read(screen));
      /*
       * Any `refreshing` prop fed from `isRefetching`, on any query object. Matched loosely on
       * purpose: `refreshing={isRefetching}`, `refreshing={summaryQ.isRefetching}` and
       * `refreshing={txQ.isRefetching}` were the three shapes that actually shipped, and a fourth
       * spelling would be the same bug.
       */
      expect(code).not.toMatch(/refreshing=\{[^}]*isRefetching[^}]*\}/);
      // `isFetching` is worse — it is true on the FIRST load as well as on every poll.
      expect(code).not.toMatch(/refreshing=\{[^}]*isFetching[^}]*\}/);
    });
  }

  for (const screen of SCREENS) {
    it(`${screen} still has a working pull-to-refresh`, () => {
      /*
       * The other half. Deleting the spinner would satisfy the assertions above and take away the
       * gesture — a customer who cannot force a refresh has a worse app than one whose spinner
       * flickers. So every screen must still declare a refresh handler.
       */
      const code = codeOnly(read(screen));
      expect(code).toMatch(/onRefresh=\{/);
      expect(code).toMatch(/refreshing=\{(manual\.refreshing|refreshing)\}/);
    });
  }
});

describe('the flag is owned by the gesture', () => {
  const HOOK = read('lib/useManualRefresh.ts');

  it('goes up when the customer pulls and down when the work settles', () => {
    expect(HOOK).toContain('setRefreshing(true)');
    expect(HOOK).toContain('setRefreshing(false)');
  });

  it('does not consult react-query for the cause of a fetch', () => {
    /*
     * The rejected alternative. Telling a poll from a pull by reverse-engineering `fetchMeta` means
     * depending on react-query internals to answer a question the `onRefresh` callback already knows
     * for certain. A flag owned by the gesture cannot be wrong about the gesture.
     */
    const code = codeOnly(HOOK);
    expect(code).not.toMatch(/isRefetching|isFetching|fetchMeta|fetchStatus/);
  });

  it('waits for every refetcher, and survives one of them failing', () => {
    /*
     * `allSettled` and not `all`: with `all`, one failing request rejects and the spinner stays up for
     * ever, so the screen looks hung — worse than the failure it is reporting. Each query renders its
     * own error state; this only decides when the gesture is over.
     */
    expect(HOOK).toContain('Promise.allSettled');
    expect(HOOK).not.toContain('Promise.all(');
  });

  it('does not set state on an unmounted screen', () => {
    // A customer can pull and immediately navigate away; the request outlives the screen.
    expect(HOOK).toMatch(/mounted\.current/);
  });
});

describe('the 15-second poll is untouched', () => {
  it('is still the global default', () => {
    /*
     * The point worth stating. The fix is not "poll less" — suppressing the refresh to quiet the
     * spinner would trade a visible symptom for a stale balance, which is the opposite of what was
     * asked for. The data still refreshes every 15 seconds on every screen; the customer is simply
     * not told.
     */
    const client = read('lib/queryClient.ts');
    expect(client).toContain('refetchInterval: 15 * 1000');
    // Foreground only. A phone in a pocket must not poll the API for hours.
    expect(client).toContain('refetchIntervalInBackground: false');
  });
});

describe('live(0) means no timer, not "inherit the global one"', () => {
  it('returns an explicit false', () => {
    /*
     * This returned `{}` — an absent key — on the reasoning that absent is more explicit than falsy.
     * That was wrong in the one direction that matters: an absent key does not mean "off", it means
     * INHERIT, and `queryClient.ts` sets a 15-second default. So every spec that asked for no polling
     * got the global poll instead, silently. `DASHBOARD_QUERIES.virtualAccount` is the clearest
     * example — its own comment reads "an account number is issued once and never changes. Polling it
     * would be pure waste" — and it was being polled four times a minute.
     */
    expect(live(0)).toEqual({ refetchInterval: false });
    expect(live(-1)).toEqual({ refetchInterval: false });
    expect(live(Number.NaN)).toEqual({ refetchInterval: false });
  });

  it('still passes a positive interval through, foreground-only', () => {
    expect(live(15_000)).toEqual({ refetchInterval: 15_000, refetchIntervalInBackground: false });
  });
});

describe('the Money screen marker reports a month change, not a fetch', () => {
  const MONEY = codeOnly(read('app/(tabs)/money.tsx'));

  it('compares the answered month against the requested one', () => {
    /*
     * The condition was `isFetching && !isLoading`, true for every refetch of loaded data — so a
     * spinner appeared at the top of the screen four times a minute while somebody was reading it.
     * What the marker MEANS is "the figures below belong to a different month from the heading",
     * which is a comparison and not a fetch state.
     */
    expect(MONEY).toContain("summary.month !== monthParam");
    expect(MONEY).not.toMatch(/summaryQ\.isFetching/);
  });

  it('does not treat a null month as a mismatch', () => {
    // `month` is null when the window is not a single calendar month — not a reason to spin.
    expect(MONEY).toContain('summary.month !== null');
  });
});
