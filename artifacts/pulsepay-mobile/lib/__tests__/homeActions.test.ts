import { describe, it, expect } from 'vitest';
import {
  HOME_COLLAPSED_COUNT,
  HOME_RECENT_TX_COUNT,
  QUICK_ACTIONS,
  SERVICE_ROWS,
  HOME_SEARCH_ROWS,
  SERVICE_SECTIONS,
  filterServices,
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

  it('leads with Transfer, then the bills people pay most, as Kuda does', () => {
    expect(visibleQuickActions(false).map((a) => a.label)).toEqual([
      'Transfer',
      'Airtime',
      'Data',
      'Electricity',
    ]);
  });

  it('shows everything once expanded, in the same order', () => {
    expect(visibleQuickActions(true)).toEqual(QUICK_ACTIONS);
    expect(visibleQuickActions(true).slice(0, 4)).toEqual(visibleQuickActions(false));
  });

  it('keeps the non-service actions behind "View more"', () => {
    const hidden = visibleQuickActions(true).slice(HOME_COLLAPSED_COUNT).map((a) => a.label);
    expect(hidden).toEqual(['Cable TV', 'Cards', 'Subscriptions', 'Vault']);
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

describe('the Services tab is the full catalogue', () => {
  it('contains every Home quick action except Transfer, which lives on Home', () => {
    const services = new Set(SERVICE_ROWS.map((s) => s.route));
    for (const route of homeActionRoutes().filter((r) => r !== '/(tabs)/transfer')) {
      expect(services.has(route), `${route} is on Home but not in Services`).toBe(true);
    }
  });

  it('has no Transfer or Add Money tile, and does have Schedule', () => {
    const labels = SERVICE_ROWS.map((s) => s.label);
    expect(labels).not.toContain('Transfer');
    expect(labels).not.toContain('Add Money');
    expect(labels).toContain('Schedule');
  });

  it('still finds Transfer and Add Money from the Home search', () => {
    const labels = HOME_SEARCH_ROWS.map((s) => s.label);
    expect(labels).toContain('Transfer');
    expect(labels).toContain('Add Money');
  });

  it('offers Subscriptions, which is where a recurring charge is stopped', () => {
    const row = SERVICE_ROWS.find((s) => s.route === '/subscriptions');
    expect(row, 'Subscriptions must be reachable from Services').toBeDefined();
    expect(row!.label).toBe('Subscriptions');
  });

  it('puts every tile in a known section, and leaves no section empty', () => {
    for (const s of SERVICE_ROWS) expect(SERVICE_SECTIONS).toContain(s.section);
    for (const sec of SERVICE_SECTIONS) {
      expect(SERVICE_ROWS.some((s) => s.section === sec), `${sec} is empty`).toBe(true);
    }
  });

  it('lists no route twice', () => {
    const routes = SERVICE_ROWS.map((s) => s.route);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it('carries the account shortcuts people look for, and opens More for the rest', () => {
    const routes = SERVICE_ROWS.map((s) => s.route);
    for (const route of ['/support', '/limit-upgrade', '/transactions', '/security', '/account']) {
      expect(routes, `${route} should be reachable from Services`).toContain(route);
    }
    // The name correction form keeps its single entry point on More (changeRequest.test).
    expect(routes).not.toContain('/name-change');
  });

  it('search matches labels, sections and everyday words, and an empty query shows everything', () => {
    expect(filterServices('')).toEqual(SERVICE_ROWS);
    expect(filterServices('elec').map((s) => s.label)).toEqual(['Electricity']);
    expect(filterServices('nepa').map((s) => s.label)).toEqual(['Electricity']);
    expect(filterServices('dstv').map((s) => s.label)).toEqual(['Cable TV']);
    expect(filterServices('limit')[0].label).toBe('Limit Upgrade');
    expect(filterServices('complaint').map((s) => s.label)).toEqual(['Help & Support']);
    expect(filterServices('  BILLS ').length).toBe(5);
    expect(filterServices('zzz')).toEqual([]);
  });

  it('puts a label match ahead of a keyword match', () => {
    const internet = filterServices('internet').map((s) => s.label);
    expect(internet).toEqual(['Data', 'Broadband']);
    expect(filterServices('data')[0].label).toBe('Data');
  });
});

describe('the Home search reaches everything', () => {
  it('covers every Services tile', () => {
    for (const row of SERVICE_ROWS) expect(HOME_SEARCH_ROWS).toContain(row);
  });

  it('finds account screens that are not on Services', () => {
    expect(filterServices('dark mode', HOME_SEARCH_ROWS).map((s) => s.label)).toEqual(['App Preferences']);
    expect(filterServices('bvn', HOME_SEARCH_ROWS).map((s) => s.label)).toEqual(['Identity Verification']);
    expect(filterServices('account details', HOME_SEARCH_ROWS)[0].label).toBe('Account Details');
  });

  it('lists no route twice', () => {
    const routes = HOME_SEARCH_ROWS.map((s) => s.route);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it('leaves the name correction form to More, via the More result', () => {
    expect(HOME_SEARCH_ROWS.map((s) => s.route)).not.toContain('/name-change');
    expect(filterServices('date of birth', HOME_SEARCH_ROWS).map((s) => s.label)).toEqual(['More']);
  });
});
