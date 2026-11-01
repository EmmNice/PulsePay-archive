import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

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
    expect(prefetch).toContain('[...spec.key]');
  });

  it('no dashboard query key is written as a bare literal any more', () => {
    for (const literal of ["queryKey: ['wallet']", "queryKey: ['transactions']"]) {
      expect(dashboard, `${literal} should come from DASHBOARD_QUERIES`).not.toContain(literal);
    }
  });
});

describe('the launch window is used', () => {
  it('prefetches as soon as the session resolves', () => {
    expect(authContext).toContain('prefetchDashboard(queryClient)');
  });

  it('does not await the prefetch', () => {
    expect(authContext).toMatch(/void\s+prefetchDashboard\(/);
    expect(authContext).not.toMatch(/await\s+prefetchDashboard\(/);
  });

  it('hydrates from disk BEFORE the screen can mount, and does await that', () => {
    expect(authContext).toMatch(/await\s+hydrateQueryCache\(/);
  });

  it('hydrates with the authenticated customer, never before one is known', () => {
    // The auth epoch is passed too (account-switch race fix, #728), so a snapshot hydrating while a
    // different customer signs in stops writing instead of leaking into the new session.
    expect(authContext).toMatch(/hydrateQueryCache\(me\.id,\s*startedEpoch\)/);
  });
});

describe('the persisted cache is destroyed at the auth boundary', () => {
  it('clearQueryCacheForAuthChange removes the snapshot from disk', () => {
    const fn = queryClient.slice(queryClient.indexOf('export async function clearQueryCacheForAuthChange'));
    expect(fn).toContain('queryClient.clear()');
    expect(fn).toContain('QUERY_SNAPSHOT_KEY');
    expect(fn).toMatch(/preferenceStore\.remove\(QUERY_SNAPSHOT_KEY\)/);
  });

  it('that function is still called on every auth transition', () => {
    const calls = authContext.match(/clearQueryCacheForAuthChange\(\)/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });

  it('the snapshot is written only for a signed-in customer', () => {
    expect(authContext).toMatch(/saveQueryCache\(userId\)/);
    expect(authContext).toMatch(/const userId = user\?\.id;\s*if \(!userId\) return;/);
  });
});

describe('the real waterfall is gone', () => {
  it('the virtual-account query is no longer gated on onboarding status', () => {
    expect(accountHook).not.toContain('enabled: provisioned');
  });

  it('still tolerates the 404 that a customer with no account gets', () => {
    expect(accountHook).toContain('retry: false');
  });
});

describe('non-critical boot work is deferred', () => {
  it('the OTA check waits for interactions to settle', () => {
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
    expect(rootLayout).toMatch(/handle\.cancel\(\)/);
  });
});

describe('one skeleton, and nothing that pops in under it', () => {
  it('the dashboard has a single paint decision', () => {
    expect(dashboard).toContain('shouldShowDashboardSkeleton');
    expect(dashboard).toContain('<DashboardSkeleton');
  });

  it('the four per-card loading branches are gone', () => {
    expect(dashboard).not.toContain('walletQ.isLoading');
    expect(dashboard).not.toContain('txQ.isLoading');
  });

  it('the promo banner reserves its slot instead of injecting 150px', () => {
    const banner = code('components/PromoBanner.tsx');
    expect(banner).toContain('styles.reserved');
    expect(banner).toMatch(/isPending \?/);
  });

  it('the reserved slot is the same height as the banner it stands in for', () => {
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
    expect(dashboard).toMatch(/<DashboardSkeleton\s+showBanner=/);
    expect(dashboard).toContain('shouldReserveBannerSlot');
  });

  it('reads the banner through the shared spec, so it shares one cache entry', () => {
    expect(dashboard).toContain('DASHBOARD_QUERIES.banners.key');
    expect(dashboard).toContain('DASHBOARD_QUERIES.banners.path');
  });

  it('the account number waits in the gate rather than appearing inside a drawn card', () => {
    expect(dashboard).toContain('account: account.facts');
    expect(code('hooks/useAccountNumber.ts')).toContain('combineAccountFacts');
  });

  it('a failed activity list says so instead of rendering an empty heading', () => {
    expect(dashboard).toMatch(/couldn&apos;t load your recent activity/);
    expect(dashboard).toContain('txQ.refetch()');
  });
});

describe('the balance is never a fabricated zero', () => {
  it('the dashboard stopped defaulting it', () => {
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
