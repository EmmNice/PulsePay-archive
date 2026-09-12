/**
 * The dashboard launch path, asserted against the source.
 *
 * ## Why source text and not a render
 *
 * Every test in this package is either a pure-module unit test or a source scanner — React
 * Native's Flow-typed source defeats the Vitest transform, so there is no renderer available
 * (see the note in `dashboardContrast.test.ts`). The rules below are wiring facts: is the
 * prefetch fired on the auth path, is the snapshot deleted at the auth boundary, do two files
 * agree on a query key. None of those can be observed from a pure function, and all of them
 * break silently.
 *
 * ## What each group is holding shut
 *
 * The parity group exists because the prefetch and the screen must ask for the SAME
 * `queryKey`. Warming `['wallet']` while the screen asks for `['wallet', userId]` is a
 * no-op that looks like a working optimisation — the launch is exactly as slow as before and
 * nothing fails.
 *
 * The auth-boundary group is the important one. `lib/queryClient.ts` documents a real
 * cross-customer leak, and persisting the cache to disk makes that class of mistake survive a
 * process restart. The ownership check in `queryPersistence.ts` is what makes a failure here
 * harmless, but the DELETION is the mechanism and it has to be at the boundary.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

/**
 * Comments stripped before matching.
 *
 * Mandatory here: every file in this change carries a docblock explaining the bug it fixes, and
 * those docblocks quote the code they warn against — `enabled: provisioned`,
 * `walletQ.data?.balance ?? 0`, `return null`. A scan that kept comments would find the string
 * in the prose and pass, or fail, on the wrong evidence. This has already cost this codebase
 * two rounds.
 */
function code(rel: string): string {
  return read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const dashboard = code('app/(tabs)/index.tsx');
const authContext = code('context/AuthContext.tsx');
const queryClient = code('lib/queryClient.ts');
const rootLayout = code('app/_layout.tsx');
const accountHook = code('hooks/useAccountNumber.ts');

describe('the dashboard and the prefetcher cannot ask for different keys', () => {
  it('the screen builds its queries from the shared spec', () => {
    /*
     * Not three hand-written `useQuery` calls with literal keys. The concurrency was never the
     * problem — none of these had an `enabled` gate, so React Query already fired them together
     * — but two copies of the key list in two files is a drift waiting to happen.
     */
    expect(dashboard).toContain('DASHBOARD_QUERIES.wallet.key');
    expect(dashboard).toContain('DASHBOARD_QUERIES.transactions.key');
    expect(dashboard).toContain('DASHBOARD_QUERIES.unreadCount.key');
  });

  it('aggregates them in one useQueries call', () => {
    expect(dashboard).toContain('useQueries(');
  });

  it('the prefetcher reads the same module', () => {
    const prefetch = code('lib/dashboardPrefetch.ts');
    expect(prefetch).toContain("from './dashboardQueries'");
    expect(prefetch).toContain('PREFETCH_SPECS');
    // Built from the spec's own key, never a literal.
    expect(prefetch).toContain('[...spec.key]');
  });

  it('no dashboard query key is written as a bare literal any more', () => {
    /*
     * The specific regression: someone adds a fourth card, writes `queryKey: ['cards']` inline,
     * and the prefetch silently does not cover it. The keys live in one file so that adding a
     * query means editing the list.
     */
    for (const literal of ["queryKey: ['wallet']", "queryKey: ['transactions']"]) {
      expect(dashboard, `${literal} should come from DASHBOARD_QUERIES`).not.toContain(literal);
    }
  });
});

describe('the launch window is used', () => {
  it('prefetches as soon as the session resolves', () => {
    /*
     * The whole optimisation. `app/index.tsx` routes on `user`, so the dashboard did not mount
     * — and its requests did not start — until the reveal was already lifting. Firing them here
     * puts them alongside the animation instead of after it.
     */
    expect(authContext).toContain('prefetchDashboard(queryClient)');
  });

  it('does not await the prefetch', () => {
    /*
     * Blocking sign-in on six optional requests would trade the reported symptom for a worse
     * one: a customer on a bad connection held at the reveal until a marketing banner times out.
     */
    expect(authContext).toMatch(/void\s+prefetchDashboard\(/);
    expect(authContext).not.toMatch(/await\s+prefetchDashboard\(/);
  });

  it('hydrates from disk BEFORE the screen can mount, and does await that', () => {
    /*
     * The opposite requirement to the prefetch: hydration is only worth anything if it lands
     * before the first render. It is one AsyncStorage read behind its own try/catch.
     */
    expect(authContext).toMatch(/await\s+hydrateQueryCache\(/);
  });

  it('hydrates with the authenticated customer, never before one is known', () => {
    // The ownership check is the defence; calling it without an id would defeat it.
    expect(authContext).toMatch(/hydrateQueryCache\(me\.id\)/);
  });
});

describe('the persisted cache is destroyed at the auth boundary', () => {
  it('clearQueryCacheForAuthChange removes the snapshot from disk', () => {
    /*
     * THE assertion. `clear()` only empties a cache that dies with the JS context anyway; the
     * snapshot outlives the process, so a wipe that stopped at memory would leave customer A's
     * balance and account number on disk for customer B's next launch.
     */
    const fn = queryClient.slice(queryClient.indexOf('export async function clearQueryCacheForAuthChange'));
    expect(fn).toContain('queryClient.clear()');
    expect(fn).toContain('QUERY_SNAPSHOT_KEY');
    expect(fn).toMatch(/preferenceStore\.remove\(QUERY_SNAPSHOT_KEY\)/);
  });

  it('that function is still called on every auth transition', () => {
    /*
     * Sign-in as well as sign-out — a crash or a server-side expiry can leave entries behind
     * that the next sign-in would read. Five call sites today; the count is asserted loosely
     * because adding an auth path should not fail this, but removing them all must.
     */
    const calls = authContext.match(/clearQueryCacheForAuthChange\(\)/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });

  it('the snapshot is written only for a signed-in customer', () => {
    // Nothing may be left on disk by a signed-out app for the next person holding the handset.
    expect(authContext).toMatch(/saveQueryCache\(userId\)/);
    expect(authContext).toMatch(/const userId = user\?\.id;\s*if \(!userId\) return;/);
  });
});

describe('the real waterfall is gone', () => {
  it('the virtual-account query is no longer gated on onboarding status', () => {
    /*
     * This was the only `enabled:` in the dashboard tree, and it made the account number the
     * end of a three-hop serial chain: /api/auth/me → /api/onboarding/status →
     * /api/virtual-account. Three round trips before a NUBAN could render.
     */
    expect(accountHook).not.toContain('enabled: provisioned');
  });

  it('still tolerates the 404 that a customer with no account gets', () => {
    // One cheap 404 in parallel, rather than a whole round trip added to everyone's critical path.
    expect(accountHook).toContain('retry: false');
  });
});

describe('non-critical boot work is deferred', () => {
  it('the OTA check waits for interactions to settle', () => {
    /*
     * The bundle DOWNLOAD competes for bandwidth with /api/auth/me and the prefetched dashboard
     * queries. On a mobile connection it is not a background task; it is the reason they are
     * slow. Deferring costs nothing because a fetched bundle is only applied at the next cold
     * start regardless.
     */
    expect(rootLayout).toContain('InteractionManager.runAfterInteractions');
    expect(rootLayout).toMatch(/useOtaUpdates\(\{\s*enabled:/);
  });

  it('the hook honours that flag', () => {
    const ota = code('hooks/useOtaUpdates.ts');
    expect(ota).toMatch(/if \(!enabled\) return;/);
  });

  it('notification setup is deferred too', () => {
    const deferred = rootLayout.slice(rootLayout.indexOf('InteractionManager'));
    expect(deferred).toContain('configureNotifications()');
  });

  it('cancels its deferred work on unmount', () => {
    // A pending runAfterInteractions callback firing into an unmounted tree sets state on it.
    expect(rootLayout).toMatch(/handle\.cancel\(\)/);
  });
});

describe('one skeleton, and nothing that pops in under it', () => {
  it('the dashboard has a single paint decision', () => {
    expect(dashboard).toContain('shouldShowDashboardSkeleton');
    expect(dashboard).toContain('<DashboardSkeleton');
  });

  it('the four per-card loading branches are gone', () => {
    /*
     * `walletQ.isLoading` drew a grey box, `txQ.isLoading` drew five bars, each on its own
     * schedule. That is literally what "loads in pieces" describes.
     */
    expect(dashboard).not.toContain('walletQ.isLoading');
    expect(dashboard).not.toContain('txQ.isLoading');
  });

  it('the promo banner reserves its slot instead of injecting 150px', () => {
    /*
     * The worst shift on the screen: it rendered nothing while loading and then inserted a
     * banner's height into a settled layout, pushing the quick actions and the whole activity
     * list down.
     *
     * `isPending` and not `isLoading`: the query is `retry: false`, so after a failure
     * `isLoading` goes false while data stays undefined — keying on it would leave a permanent
     * hole on any account whose banner request failed.
     */
    const banner = code('components/PromoBanner.tsx');
    expect(banner).toContain('styles.reserved');
    expect(banner).toMatch(/isPending \?/);
  });

  it('the reserved slot is the same height as the banner it stands in for', () => {
    /*
     * Three numbers in three files that have to agree, which is how the shift comes back. Read
     * out of the source rather than trusted.
     */
    const banner = code('components/PromoBanner.tsx');
    const imageHeight = banner.match(/image:\s*\{[^}]*height:\s*(\d+)/)?.[1];
    const reservedHeight = banner.match(/reserved:\s*\{[^}]*height:\s*(\d+)/)?.[1];
    const frameHeight = banner.match(/frame:\s*\{[^}]*height:\s*(\d+)/)?.[1];
    const plainHeight = banner.match(/plain:\s*\{[^}]*height:\s*(\d+)/)?.[1];
    expect(imageHeight).toBeDefined();
    expect(reservedHeight).toBe(imageHeight);
    expect(frameHeight).toBe(imageHeight);
    expect(plainHeight).toBe(imageHeight);

    const skeleton = code('components/DashboardSkeleton.tsx');
    const declared = skeleton.match(/SKELETON_BANNER_HEIGHT\s*=\s*(\d+)/)?.[1];
    expect(declared).toBe(imageHeight);
  });

  it('the balance skeleton matches the balance card height', () => {
    const skeleton = code('components/DashboardSkeleton.tsx');
    const declared = skeleton.match(/SKELETON_BALANCE_HEIGHT\s*=\s*(\d+)/)?.[1];
    expect(declared).toBe('160');
  });

  it('the skeleton is TOLD whether to hold the banner slot', () => {
    /*
     * `<DashboardSkeleton />` was rendered with no `showBanner`, and the prop defaults to false —
     * so the skeleton reserved nothing, and `PromoBanner` then reserved 150px a frame after the
     * gate opened. The banner's own reserve was correct in isolation and the two passes did not
     * agree, which is a layout shift assembled out of two fixes.
     */
    expect(dashboard).toMatch(/<DashboardSkeleton\s+showBanner=/);
    expect(dashboard).toContain('shouldReserveBannerSlot');
  });

  it('reads the banner through the shared spec, so it shares one cache entry', () => {
    /*
     * The screen needs the banner's loading state to size the skeleton, and `PromoBanner` owns
     * the query. Asking for it under the SAME key means React Query serves both from one entry
     * and no second request is made. A hand-written key here would double the request and, worse,
     * size the skeleton from a query nobody else is waiting on.
     */
    expect(dashboard).toContain('DASHBOARD_QUERIES.banners.key');
    expect(dashboard).toContain('DASHBOARD_QUERIES.banners.path');
  });

  it('the account number waits in the gate rather than appearing inside a drawn card', () => {
    /*
     * The last independent reveal, and the only one that changed something already on screen: the
     * card rendered a "Verify" pill, then swapped it for a NUBAN a round trip later. The hook has
     * exposed `facts` since this change specifically so the screen cannot forget to gate on it —
     * it already exposed `isLoading`, and the screen simply never read it.
     */
    expect(dashboard).toContain('account: account.facts');
    expect(code('hooks/useAccountNumber.ts')).toContain('combineAccountFacts');
  });

  it('a failed activity list says so instead of rendering an empty heading', () => {
    /*
     * `txQ.data === undefined ? null` put a real "Recent activity" heading above nothing at all,
     * which reads as "you have no transactions" to a customer who may have plenty. Same
     * distinction the balance card draws.
     */
    expect(dashboard).toMatch(/couldn&apos;t load your recent activity/);
    expect(dashboard).toContain('txQ.refetch()');
  });
});

describe('the balance is never a fabricated zero', () => {
  it('the dashboard stopped defaulting it', () => {
    /*
     * `balance={walletQ.data?.balance ?? 0}` rendered ₦0.00 as a fact on a failed request. To a
     * customer with money that is indistinguishable from having been emptied.
     */
    expect(dashboard).not.toContain('walletQ.data?.balance ?? 0');
  });

  it('it passes a resolved three-state display instead', () => {
    expect(dashboard).toContain('resolveBalance(');
    expect(dashboard).toContain('balance={balance}');
  });

  it('and offers a retry', () => {
    expect(dashboard).toContain('onRetryBalance');
    const card = code('components/BalanceCard.tsx');
    expect(card).toContain('balance-unavailable');
    expect(card).toContain('balance-retry');
  });
});

describe('heavy dashboard subtrees are memoised', () => {
  it('because the React compiler is NOT enabled', () => {
    /*
     * `babel-plugin-react-compiler` is a devDependency, which makes it look as though
     * memoisation is automatic. `babel.config.js` lists only `babel-preset-expo`, so nothing is
     * memoised and the app had zero `React.memo` in it. If the plugin is ever switched on, this
     * assertion is the note explaining why the manual memos can then be reconsidered.
     */
    const babel = read('babel.config.js');
    expect(babel).not.toContain('react-compiler');
  });

  it.each([
    ['components/BalanceCard.tsx', 'BalanceCard'],
    ['components/PromoBanner.tsx', 'PromoBanner'],
    ['components/DashboardSkeleton.tsx', 'DashboardSkeleton'],
  ])('%s memoises %s', (file, name) => {
    const source = code(file);
    expect(source).toMatch(new RegExp(`(React\\.)?memo\\(function ${name}`));
  });
});
