import { describe, it, expect } from 'vitest';
import {
  HOME_COLLAPSED_COUNT,
  HOME_RECENT_TX_COUNT,
  QUICK_ACTIONS,
  SERVICE_ROWS,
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

describe('the Services tab is the full catalogue', () => {
  it('contains every Home quick action, so Home is only a shortcut into it', () => {
    const services = new Set(SERVICE_ROWS.map((s) => s.route));
    for (const route of homeActionRoutes()) {
      expect(services.has(route), `${route} is on Home but not in Services`).toBe(true);
    }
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

  it('leaves account matters to the More screen', () => {
    const routes = SERVICE_ROWS.map((s) => s.route);
    for (const gone of ['/support', '/limit-upgrade', '/name-change', '/security', '/kyc']) {
      expect(routes, `${gone} belongs on More`).not.toContain(gone);
    }
  });

  it('search matches labels and sections, and an empty query shows everything', () => {
    expect(filterServices('')).toEqual(SERVICE_ROWS);
    expect(filterServices('elec').map((s) => s.label)).toEqual(['Electricity']);
    expect(filterServices('bills').length).toBe(5);
    expect(filterServices('zzz')).toEqual([]);
  });
});
