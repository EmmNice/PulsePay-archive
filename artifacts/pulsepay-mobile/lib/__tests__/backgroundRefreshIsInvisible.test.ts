import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { live } from '../dashboardState';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const codeOnly = (source: string): string =>
  source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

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
      expect(code).not.toMatch(/refreshing=\{[^}]*isRefetching[^}]*\}/);
      expect(code).not.toMatch(/refreshing=\{[^}]*isFetching[^}]*\}/);
    });
  }

  for (const screen of SCREENS) {
    it(`${screen} still has a working pull-to-refresh`, () => {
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
    const code = codeOnly(HOOK);
    expect(code).not.toMatch(/isRefetching|isFetching|fetchMeta|fetchStatus/);
  });

  it('waits for every refetcher, and survives one of them failing', () => {
    expect(HOOK).toContain('Promise.allSettled');
    expect(HOOK).not.toContain('Promise.all(');
  });

  it('does not set state on an unmounted screen', () => {
    expect(HOOK).toMatch(/mounted\.current/);
  });
});

describe('the 15-second poll is untouched', () => {
  it('is still the global default', () => {
    const client = read('lib/queryClient.ts');
    expect(client).toContain('refetchInterval: 15 * 1000');
    expect(client).toContain('refetchIntervalInBackground: false');
  });
});

describe('live(0) means no timer, not "inherit the global one"', () => {
  it('returns an explicit false', () => {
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
    expect(MONEY).toContain("summary.month !== monthParam");
    expect(MONEY).not.toMatch(/summaryQ\.isFetching/);
  });

  it('does not treat a null month as a mismatch', () => {
    expect(MONEY).toContain('summary.month !== null');
  });
});
