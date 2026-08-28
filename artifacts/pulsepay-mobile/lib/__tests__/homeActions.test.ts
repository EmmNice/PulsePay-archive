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
    // The grid is four columns wide (width: '25%'). A collapsed count that is not a
    // multiple of four leaves a gap that reads as a rendering fault.
    expect(HOME_COLLAPSED_COUNT % 4).toBe(0);
  });

  it('shows the four most-used actions first', () => {
    expect(visibleQuickActions(false).map((a) => a.label)).toEqual([
      'Transfer',
      'Airtime',
      'Data',
      'Cards',
    ]);
  });

  it('shows everything once expanded, in the same order', () => {
    expect(visibleQuickActions(true)).toEqual(QUICK_ACTIONS);
    // Expanding must ADD to what was already on screen, not reshuffle it — the tile a
    // customer was reaching for must not move out from under their thumb.
    expect(visibleQuickActions(true).slice(0, 4)).toEqual(visibleQuickActions(false));
  });

  it('hides the periodic actions rather than the daily ones', () => {
    const hidden = visibleQuickActions(true).slice(HOME_COLLAPSED_COUNT).map((a) => a.label);
    expect(hidden).toEqual(['Electricity', 'Cable TV', 'Subscriptions', 'Vault']);
  });

  it('knows there is something to expand, and how much', () => {
    // Both drive the control's presence and its label. If the array ever shrinks to four,
    // the control should disappear rather than promise nothing.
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
  it('lists two payments, not a page of them', () => {
    // Home answers "did my last payment go through?". The history has its own screen,
    // reached by the "See all" link next to this section.
    expect(HOME_RECENT_TX_COUNT).toBe(2);
  });
});

describe('the Services tab is not a second copy of Home', () => {
  it('repeats none of Home’s quick actions', () => {
    const homeRoutes = new Set(homeActionRoutes());
    const overlap = SERVICE_ROWS.filter((s) => homeRoutes.has(s.route)).map((s) => s.label);
    expect(overlap).toEqual([]);
  });

  it('no longer lists the bills and top-ups', () => {
    // These five were the duplication: five of nine Services rows were Home tiles.
    const labels = SERVICE_ROWS.map((s) => s.label);
    for (const gone of ['Airtime', 'Data', 'Electricity', 'Cable TV', 'Subscriptions']) {
      expect(labels, `${gone} is still duplicated in Services`).not.toContain(gone);
    }
  });

  it('keeps what Home does not offer', () => {
    expect(SERVICE_ROWS.map((s) => s.label)).toEqual([
      'Transactions',
      'Referrals',
      'Help & support',
    ]);
  });

  it('does not list Fin, which is now a tab of its own', () => {
    /*
     * Fin was `Ask Fin (Money AI)` here while it was a modal two levels down. It has its
     * own tab in the bottom bar now, so a row here is the same duplication that took
     * Airtime, Data, Electricity and Cable TV out of this list.
     */
    const labels = SERVICE_ROWS.map((s) => s.label).join(' | ');
    expect(labels).not.toMatch(/Fin/);
    expect(SERVICE_ROWS.map((s) => s.route)).not.toContain('/money-ai');
    expect(SERVICE_ROWS.map((s) => s.route)).not.toContain('/(tabs)/fin');
  });

  it('still has enough rows to be worth a tab', () => {
    // A guard against the de-duplication being taken further until Services is empty.
    expect(SERVICE_ROWS.length).toBeGreaterThanOrEqual(3);
  });

  it('every row has a real-looking route, and none is listed twice', () => {
    const routes = SERVICE_ROWS.map((s) => s.route);
    for (const r of routes) expect(r.startsWith('/')).toBe(true);
    expect(new Set(routes).size).toBe(routes.length);
  });
});
