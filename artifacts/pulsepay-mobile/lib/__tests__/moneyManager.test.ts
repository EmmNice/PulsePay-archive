import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  billStateLabel,
  bucketLabel,
  canConfirmSalary,
  compactNaira,
  niceMax,
  ordinal,
  payRouteFor,
  previewSplits,
  rangeDates,
  usedShare,
} from '../moneyManager';
import { SERVICE_ROWS, filterServices } from '../homeActions';
import { resolveNotificationRoute } from '../notificationsLogic';
import { resolveFinDestination } from '../finDestinations';

const ROOT = join(__dirname, '..', '..');
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8');
const lagos = (iso: string) => new Date(Date.parse(`${iso}+01:00`));

describe('Money Manager is a service', () => {
  it('has a tile in Money, found by the words people use', () => {
    const tile = SERVICE_ROWS.find((r) => r.label === 'Money Manager');
    expect(tile).toMatchObject({ section: 'Money', route: '/money-manager', icon: 'pie-chart' });
    for (const word of ['budget', 'salary', 'safe to spend']) {
      expect(filterServices(word).some((r) => r.route === '/money-manager'), word).toBe(true);
    }
  });

  it('has every screen it links to', () => {
    for (const screen of ['index', 'salary', 'budgets', 'bills', 'analytics', 'goals']) {
      expect(existsSync(join(ROOT, 'app', 'money-manager', `${screen}.tsx`)), screen).toBe(true);
    }
  });

  it('opens from its notifications and from Fin', () => {
    expect(resolveNotificationRoute({ url: '/money-manager' })).toBe('/money-manager');
    expect(resolveNotificationRoute({ url: '/money-manager/bills' })).toBe('/money-manager/bills');
    expect(resolveNotificationRoute({ url: '/money-manager/evil' })).toBe('/(tabs)');
    expect(resolveFinDestination({ destination: 'money_manager_salary', label: '', summary: '' })).toBe('/money-manager/salary');
  });
});

describe('salary split preview', () => {
  it('matches the server: percentages of the whole, capped at what is left, in kobo', () => {
    const p = previewSplits(250_000, [
      { label: 'Savings', destination: 'vault', vaultId: 1, mode: 'percent', value: 20 },
      { label: 'Rent', destination: 'set_aside', vaultId: null, mode: 'fixed', value: 250_000 },
    ]);
    expect(p.splits).toEqual([
      { label: 'Savings', amount: 50_000 },
      { label: 'Rent', amount: 200_000 },
    ]);
    expect(p.remaining).toBe(0);
  });

  it('offers a hand split only for a salary waiting on the customer or partly done', () => {
    expect(canConfirmSalary({ status: 'not_authorised' })).toBe(true);
    expect(canConfirmSalary({ status: 'partial' })).toBe(true);
    expect(canConfirmSalary({ status: 'allocated' })).toBe(false);
  });
});

describe('chart helpers', () => {
  it('rounds an axis top up to a readable number', () => {
    expect(niceMax(37_400)).toBe(40_000);
    expect(niceMax(1_240_000)).toBe(1_500_000);
    expect(niceMax(0)).toBe(1);
  });

  it('writes short amounts in figures', () => {
    expect(compactNaira(40_000)).toBe('₦40k');
    expect(compactNaira(1_500_000)).toBe('₦1.5m');
    expect(compactNaira(950)).toBe('₦950');
  });

  it('labels days and months', () => {
    expect(bucketLabel('2026-10-14')).toBe('14 Oct');
    expect(bucketLabel('2026-10')).toBe('Oct');
    expect(ordinal(1)).toBe('st');
    expect(ordinal(12)).toBe('th');
    expect(ordinal(23)).toBe('rd');
  });

  it('clamps progress for drawing only', () => {
    expect(usedShare(15_000, 10_000)).toBe(1);
    expect(usedShare(5_000, 10_000)).toBe(0.5);
    expect(usedShare(5_000, null)).toBe(0);
  });
});

describe('date ranges', () => {
  const now = lagos('2026-11-10T09:00:00');
  it('covers whole Lagos months', () => {
    expect(rangeDates('this_month', now)).toEqual({ from: '2026-11-01', to: '2026-11-10' });
    expect(rangeDates('last_month', now)).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(rangeDates('three_months', now)).toEqual({ from: '2026-09-01', to: '2026-11-10' });
    expect(rangeDates('six_months', now)).toEqual({ from: '2026-06-01', to: '2026-11-10' });
  });
});

describe('bills', () => {
  it('says when a bill is due in plain words', () => {
    expect(billStateLabel({ nextDueDate: '2026-11-12' }, '2026-11-10')).toBe('Due in 2 days');
    expect(billStateLabel({ nextDueDate: '2026-11-11' }, '2026-11-10')).toBe('Due tomorrow');
    expect(billStateLabel({ nextDueDate: '2026-11-08' }, '2026-11-10')).toBe('Overdue by 2 days');
  });

  it('sends "Pay now" to the screen that already pays that bill', () => {
    expect(payRouteFor('electricity')).toBe('/electricity');
    expect(payRouteFor('cable')).toBe('/cable');
    expect(payRouteFor('rent')).toBe('/(tabs)/transfer');
  });
});

describe('the screens', () => {
  const salary = read('app', 'money-manager', 'salary.tsx');
  const home = read('app', 'money-manager', 'index.tsx');
  const analytics = read('app', 'money-manager', 'analytics.tsx');

  it('ask for the PIN before money can move', () => {
    expect(salary).toContain('<PinSheet');
    expect(salary).toMatch(/if \(auto\) \{\s*setPinFor\(\{ kind: 'save' \}\);/);
    expect(salary).toContain("{ pin }, { idempotencyKey: idemKey }");
  });

  it('show real data with loading, empty and error states', () => {
    for (const [name, src] of [['home', home], ['salary', salary], ['analytics', analytics]] as const) {
      expect(src, name).toContain('Skeleton');
      expect(src, name).toContain('ErrorState');
      expect(src, name).toMatch(/api\.get<[A-Za-z{]/);
    }
    expect(home).toContain("'/api/money-manager/overview'");
    expect(analytics).toContain('/api/money-manager/analytics?from=');
    expect(analytics).toContain('/api/money-manager/transactions?from=');
  });

  it('show the refresh spinner only when the customer pulls, not on background refetches', () => {
    for (const screen of ['index', 'budgets', 'bills', 'analytics', 'goals']) {
      const src = read('app', 'money-manager', `${screen}.tsx`);
      expect(src, screen).toContain('useManualRefresh(');
      expect(src, screen).toContain('refreshing={manual.refreshing}');
      expect(src, screen).not.toContain('refreshing={q.isRefetching}');
      expect(src, screen).not.toContain('isRefetching');
    }
  });

  it('the Money tab loads quietly: no spinner on refetch or month change', () => {
    const money = read('app', '(tabs)', 'money.tsx');
    expect(money).not.toContain('ActivityIndicator');
    expect(money).toContain('opacity: switchingMonth ? 0.45 : 1');
    expect(money).toContain('refreshing={manual.refreshing}');
  });

  it('let a chart be tapped through to its transactions', () => {
    expect(analytics).toContain('<FlowBarChart points={a.series} selected={bucket} onSelect={setBucket} />');
    expect(analytics).toContain('<CategoryDonut categories={a.categories} selected={category} onSelect={setCategory} />');
  });
});
