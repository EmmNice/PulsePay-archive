import { describe, it, expect } from 'vitest';
import {
  HOME_COLLAPSED_COUNT,
  HOME_RECENT_TX_COUNT,
  QUICK_ACTIONS,
  SERVICE_ROWS,
  hasHiddenQuickActions,
  hiddenQuickActionCount,
  homeActionRoutes,
  visibleQuickActions,
} from '../homeActions';

describe('the collapsed quick-action grid', () => {
  it('shows four by default', () => {
    expect(visibleQuickActions(false)).toHaveLength(4);
  });

  it('shows exactly one full row, so there is never a half-empty one', () => {
    expect(HOME_COLLAPSED_COUNT % 4).toBe(0);
  });

  it('leads the quick section with the four bill services', () => {
    expect(visibleQuickActions(false).map((a) => a.label)).toEqual([
      'Airtime',
      'Data',
      'Electricity',
      'Cable TV',
    ]);
  });

  it('shows everything once expanded, in the same order', () => {
    expect(visibleQuickActions(true)).toEqual(QUICK_ACTIONS);
    expect(visibleQuickActions(true).slice(0, 4)).toEqual(visibleQuickActions(false));
  });

  it('keeps the non-service actions behind "View more"', () => {
    const hidden = visibleQuickActions(true).slice(HOME_COLLAPSED_COUNT).map((a) => a.label);
    expect(hidden).toEqual(['Transfer', 'Cards', 'Subscriptions', 'Vault']);
  });

  it('no longer offers a "Vault" tile that opens the create form', () => {
    expect(QUICK_ACTIONS.map((a) => a.route)).not.toContain('/vault-create');
  });

  it('knows there is something to expand, and how much', () => {
    expect(hasHiddenQuickActions()).toBe(true);
    expect(hiddenQuickActionCount()).toBe(QUICK_ACTIONS.length - HOME_COLLAPSED_COUNT);
  });

  it('every action has a label, an icon and a route', () => {
    for (const a of QUICK_ACTIONS) {
      expect(a.label.length, JSON.stringify(a)).toBeGreaterThan(0);
      expect(a.icon.length, a.label).toBeGreaterThan(0);
      expect(a.route.startsWith('/'), a.label).toBe(true);
    }
  });

  it('lists no action twice', () => {
    const routes = homeActionRoutes();
    expect(new Set(routes).size).toBe(routes.length);
  });
});

describe('recent activity on Home', () => {
  it('lists three payments in one grouped card, not a page of them', () => {
    expect(HOME_RECENT_TX_COUNT).toBe(3);
  });
});

describe('the Services tab is not a second copy of Home', () => {
  it('repeats none of Home’s quick actions, except the two management screens', () => {
    const homeRoutes = new Set(homeActionRoutes());
    const overlap = SERVICE_ROWS.filter((s) => homeRoutes.has(s.route)).map((s) => s.label);
    expect(overlap.sort()).toEqual(['Pulse Vault', 'Subscriptions']);
  });

  it('no longer lists the bills and top-ups', () => {
    const labels = SERVICE_ROWS.map((s) => s.label);
    for (const gone of ['Airtime', 'Data', 'Electricity', 'Cable TV']) {
      expect(labels, `${gone} is still duplicated in Services`).not.toContain(gone);
    }
  });

  it('offers Subscriptions, which is where a recurring charge is stopped', () => {
    const row = SERVICE_ROWS.find((s) => s.route === '/subscriptions');
    expect(row, 'Subscriptions must be reachable from Services').toBeDefined();
    expect(row!.label).toBe('Subscriptions');
  });

  it('keeps what Home does not offer', () => {
    expect(SERVICE_ROWS.map((s) => s.label)).toEqual([
      'Transactions',
      'Pulse Vault',
      'Broadband',
      'Request limit upgrade',
      'Name and date of birth',
      'PulseGifts',
      'Referrals',
      'Subscriptions',
      'Help & support',
    ]);
  });

  it('offers the limit upgrade to EVERY customer, not only those who qualify', () => {
    const row = SERVICE_ROWS.find((s) => s.route === '/limit-upgrade');
    expect(row, 'the limit upgrade must be reachable from Services').toBeDefined();
    expect(row!.label).toBe('Request limit upgrade');
  });

  it('offers Pulse Vault as ONE row, not an embedded list of vaults', () => {
    const row = SERVICE_ROWS.find((s) => s.label === 'Pulse Vault');
    expect(row, 'Pulse Vault must be reachable from Services').toBeDefined();
    expect(row!.route).toBe('/vault');
  });

  it('does not list Fin, which is now a tab of its own', () => {
    const labels = SERVICE_ROWS.map((s) => s.label).join(' | ');
    expect(labels).not.toMatch(/Fin/);
    expect(SERVICE_ROWS.map((s) => s.route)).not.toContain('/money-ai');
    expect(SERVICE_ROWS.map((s) => s.route)).not.toContain('/(tabs)/fin');
  });

  it('still has enough rows to be worth a tab', () => {
    expect(SERVICE_ROWS.length).toBeGreaterThanOrEqual(3);
  });

  it('every row has a real-looking route, and none is listed twice', () => {
    const routes = SERVICE_ROWS.map((s) => s.route);
    for (const r of routes) expect(r.startsWith('/')).toBe(true);
    expect(new Set(routes).size).toBe(routes.length);
  });
});
