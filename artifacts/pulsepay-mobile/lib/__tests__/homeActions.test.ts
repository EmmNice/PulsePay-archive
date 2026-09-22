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

  it('leads the quick section with the four bill services', () => {
    /*
     * Airtime, Data, Electricity, Cable TV — the services a customer opens the app to
     * pay, and what was explicitly asked for as the first four. Transfer is not lost:
     * the home screen carries a full-width "Send Money" button above this grid.
     */
    expect(visibleQuickActions(false).map((a) => a.label)).toEqual([
      'Airtime',
      'Data',
      'Electricity',
      'Cable TV',
    ]);
  });

  it('shows everything once expanded, in the same order', () => {
    expect(visibleQuickActions(true)).toEqual(QUICK_ACTIONS);
    // Expanding must ADD to what was already on screen, not reshuffle it — the tile a
    // customer was reaching for must not move out from under their thumb.
    expect(visibleQuickActions(true).slice(0, 4)).toEqual(visibleQuickActions(false));
  });

  it('keeps the non-service actions behind "View more"', () => {
    /*
     * Transfer and Cards have their own prominent entry points (Send Money button; the
     * Cards tab), so they sit behind the fold while the services lead.
     *
     * `Vault` is among them again, as the eighth tile — restored on request, and pointing at the
     * `/vault` HUB rather than the old `/vault-create`. That route was the actual defect: tapping a
     * tile called "Vault" opened a form for making a new one, so a customer with three vaults had no
     * tile that showed them their vaults. Removing the tile had fixed the wrong half.
     */
    const hidden = visibleQuickActions(true).slice(HOME_COLLAPSED_COUNT).map((a) => a.label);
    expect(hidden).toEqual(['Transfer', 'Cards', 'Subscriptions', 'Vault']);
  });

  it('no longer offers a "Vault" tile that opens the create form', () => {
    // The specific defect, pinned: a destination named for a thing must not be a form for
    // making another one.
    expect(QUICK_ACTIONS.map((a) => a.route)).not.toContain('/vault-create');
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
  it('repeats none of Home’s quick actions, except the two management screens', () => {
    /*
     * The rule stands; the exception is named rather than the rule dropped.
     *
     * The duplication this was written against was five of nine Services rows being Home tiles,
     * which left Services with nothing of its own. Subscriptions is different in kind: since
     * creation moved to the bill screens it starts no payment, so it is a management screen like
     * Transactions and Pulse Vault — and on Home it sits at index 6, behind "View more", where
     * nobody finds it.
     *
     * Vault is the second, added on request as Home's eighth tile. Same shape of exception: `/vault`
     * is a hub that lists what a customer has already saved and offers creation from inside it, not a
     * payment flow. The old tile pointed at `/vault-create`, which is why it was removed — the
     * destination was the defect, not the shortcut.
     *
     * Listed explicitly so a THIRD overlap still fails. That is the whole value of this test: it is
     * not "overlap is allowed now", it is "these two overlaps are decisions somebody made".
     */
    const homeRoutes = new Set(homeActionRoutes());
    const overlap = SERVICE_ROWS.filter((s) => homeRoutes.has(s.route)).map((s) => s.label);
    expect(overlap.sort()).toEqual(['Pulse Vault', 'Subscriptions']);
  });

  it('no longer lists the bills and top-ups', () => {
    // These four were the duplication: bill tiles repeated as menu rows.
    const labels = SERVICE_ROWS.map((s) => s.label);
    for (const gone of ['Airtime', 'Data', 'Electricity', 'Cable TV']) {
      expect(labels, `${gone} is still duplicated in Services`).not.toContain(gone);
    }
  });

  it('offers Subscriptions, which is where a recurring charge is stopped', () => {
    /*
     * Reachability, which this feature did not have. It was a Home tile behind "View more" and
     * nothing else — so a customer who wanted to cancel a standing instruction had no route to it
     * they would find. Same class of defect as broadband shipping with no entry point.
     */
    const row = SERVICE_ROWS.find((s) => s.route === '/subscriptions');
    expect(row, 'Subscriptions must be reachable from Services').toBeDefined();
    expect(row!.label).toBe('Subscriptions');
  });

  it('keeps what Home does not offer', () => {
    /*
     * Broadband sits here rather than on Home, and that FOLLOWS the rule this list already
     * states instead of breaking it: a destination one tap away from every screen does not also
     * belong in a menu. Broadband has no Home tile, so Services is the only place it can live —
     * and it has to live somewhere, because the vending path shipped once with no entry point at
     * all. See broadbandReachability.test.ts.
     */
    expect(SERVICE_ROWS.map((s) => s.label)).toEqual([
      'Transactions',
      'Pulse Vault',
      'Broadband',
      'Request limit upgrade',
      /*
       * The name/date-of-birth correction. Moved here from a collapsed card at the bottom of
       * Personal details, which is a screen customers open to check their own phone number - so a
       * request that a person reviews over three days was sitting behind one nobody scrolls.
       *
       * It fits this list by the rule the list already states: everything here is something a
       * customer asks PulsePay to do and then waits for an answer on.
       */
      'Name and date of birth',
      /*
       * PulseGifts. Services rather than Home, and it fits the rule this list states from the other
       * direction: it is something a customer comes here to buy, and it has no Home tile, so Services
       * is the only place it can live.
       */
      'PulseGifts',
      /*
       * "Address and postcode" is deliberately absent, having been added here and then removed.
       *
       * Everything on this list is something a customer does repeatedly or on demand. Supplying a
       * postcode is a one-time correction, and a permanent row for it makes a completed step look
       * like an outstanding chore for the rest of the customer's life. The card screen prompts for
       * it, names what is missing, and stops prompting once it is there — which is what a one-time
       * fix needs and what a menu row cannot do. See addressEditable.test.ts.
       */
      'Referrals',
      'Subscriptions',
      'Help & support',
    ]);
  });

  it('offers the limit upgrade to EVERY customer, not only those who qualify', () => {
    /*
     * The eligibility gate is Tier 3, and it lives on the screen rather than on this row.
     *
     * Hiding the row from Tier 1 and Tier 2 was the obvious implementation and is the wrong one:
     * the customers who most need to know a higher limit exists — and what verification it
     * requires — would never discover it. The screen tells them what to do instead of the menu
     * silently omitting the option.
     */
    const row = SERVICE_ROWS.find((s) => s.route === '/limit-upgrade');
    expect(row, 'the limit upgrade must be reachable from Services').toBeDefined();
    expect(row!.label).toBe('Request limit upgrade');
  });

  it('offers Pulse Vault as ONE row, not an embedded list of vaults', () => {
    /*
     * The Services tab used to render every vault inline as a card, capped at `.slice(0, 2)` to
     * keep the screen a sensible height. Because withdrawn vaults are never deleted — they
     * cannot be, `vault_payouts.vault_id` references them for the audit trail — those two slots
     * filled with dead "₦0.00 · Closed" rows and hid the vaults being actively saved into.
     *
     * A row behaves like every other service here: tap it, do everything on its own screen,
     * where a list is allowed to be as long as it is.
     */
    const row = SERVICE_ROWS.find((s) => s.label === 'Pulse Vault');
    expect(row, 'Pulse Vault must be reachable from Services').toBeDefined();
    expect(row!.route).toBe('/vault');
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
