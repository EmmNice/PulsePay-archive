import { describe, expect, it } from 'vitest';
import {
  attemptOutcomeLabel,
  attemptSucceeded,
  canCancel,
  canResume,
  frequencyLabel,
  setupRouteFor,
  SUBSCRIPTION_SETUP_ROUTES,
  subscriptionStatusPresentation,
} from '../subscriptionsLogic';

const NOW = new Date('2026-08-18T12:00:00.000Z');

describe('frequencyLabel', () => {
  it('labels the supported frequencies', () => {
    expect(frequencyLabel('weekly')).toBe('Weekly');
    expect(frequencyLabel('monthly')).toBe('Monthly');
    expect(frequencyLabel('yearly')).toBe('Yearly');
  });
  it('capitalises an unknown frequency rather than dropping it', () => {
    expect(frequencyLabel('daily')).toBe('Daily');
  });
});

describe('subscriptionStatusPresentation', () => {
  it('maps each lifecycle status', () => {
    expect(subscriptionStatusPresentation({ status: 'ACTIVE', isActive: true })).toEqual({ label: 'Active', tone: 'success' });
    expect(subscriptionStatusPresentation({ status: 'PAST_DUE', isActive: true })).toEqual({ label: 'Past due', tone: 'warning' });
    expect(subscriptionStatusPresentation({ status: 'SUSPENDED', isActive: false })).toEqual({ label: 'Suspended', tone: 'destructive' });
    expect(subscriptionStatusPresentation({ status: 'CANCELLED', isActive: false })).toEqual({ label: 'Cancelled', tone: 'muted' });
  });
  it('falls back to isActive for rows with no status', () => {
    expect(subscriptionStatusPresentation({ status: null, isActive: true }).label).toBe('Active');
    expect(subscriptionStatusPresentation({ status: null, isActive: false }).label).toBe('Cancelled');
  });
});

describe('canCancel / canResume', () => {
  it('allows cancel unless already cancelled', () => {
    expect(canCancel({ status: 'ACTIVE', isActive: true })).toBe(true);
    expect(canCancel({ status: 'SUSPENDED', isActive: false })).toBe(true);
    expect(canCancel({ status: 'CANCELLED', isActive: false })).toBe(false);
  });
  it('allows resume only for suspended', () => {
    expect(canResume({ status: 'SUSPENDED' })).toBe(true);
    expect(canResume({ status: 'PAST_DUE' })).toBe(false);
    expect(canResume({ status: 'ACTIVE' })).toBe(false);
  });
});

describe('the billers a subscription can pay', () => {
  /*
   * What replaced the free-text creation form.
   *
   * `validateSubscriptionDraft`, `buildCreatePayload` and `datePresetOptions` were tested here and
   * are gone with the modal they served. Their tests are not deleted to make a failure go away —
   * the thing they described cannot be created any more, deliberately. `buildCreatePayload` emitted
   * `{name, amount, frequency, nextPaymentDate}` and no biller fields, so everything it produced
   * had `billerKind = null`, and the biller charges such a subscription with `toWalletId: null` and
   * vends nothing at all. PulsePay cannot pay Netflix. The form billed a customer every month and
   * bought nothing with the money.
   *
   * Creation now happens on the bill screens, which already hold the catalogue, the authoritative
   * price, the meter and smartcard name lookups, the PIN step-up and the fraud controls — and each
   * already ends in an auto-renew toggle whose frequency is the schedule.
   */
  it('offers exactly the kinds the server will SCHEDULE', () => {
    /*
     * `SUBSCRIPTION_CREATABLE_KINDS` in api-server/src/subscriptions/billerTarget.ts — deliberately
     * narrower than `SUBSCRIPTION_BILLER_KINDS`, which stays wide so existing airtime and data
     * schedules remain readable and cancellable.
     *
     * Airtime and data were withdrawn from recurring payment on instruction, and the reasoning holds
     * on its own: a data plan id is a perishable reference the provider can withdraw from sale
     * between renewals, and airtime has no expiry to protect against — so neither has a consequence
     * for missing a payment, which is the whole purpose of a standing instruction. Electricity and
     * cable do: the power goes off, the bouquet lapses.
     *
     * An extra entry here would offer a recurring payment the create route now refuses with
     * KIND_NOT_SCHEDULABLE; a missing one hides a product that works.
     */
    expect(SUBSCRIPTION_SETUP_ROUTES.map((r) => r.kind)).toEqual(['cable', 'electricity']);
  });

  it('points each one at the screen that can actually set it up', () => {
    const routes = Object.fromEntries(SUBSCRIPTION_SETUP_ROUTES.map((r) => [r.kind, r.route]));
    expect(routes).toEqual({
      cable: '/cable',
      electricity: '/electricity',
    });
  });

  it('describes what will be asked for, so the choice is not a guess', () => {
    for (const r of SUBSCRIPTION_SETUP_ROUTES) {
      expect(r.label.length, r.kind).toBeGreaterThan(0);
      expect(r.detail.length, r.kind).toBeGreaterThan(0);
      expect(r.icon.length, r.kind).toBeGreaterThan(0);
      expect(r.route.startsWith('/'), r.kind).toBe(true);
    }
  });

  it('resolves a stored biller kind back to its setup screen', () => {
    /*
     * There is no edit endpoint — a subscription carries a mandate ceiling the customer authorised,
     * and re-pointing it at a different plan would spend that authority on something they never
     * saw. So "change this" means "cancel and set up the new one", and this finds the right screen.
     */
    expect(setupRouteFor('cable')?.route).toBe('/cable');
    expect(setupRouteFor('CABLE')?.route).toBe('/cable');
    expect(setupRouteFor('  electricity  ')?.route).toBe('/electricity');
    /*
     * And nothing for the withdrawn kinds. An existing airtime subscription is still LISTED and
     * cancellable — `subscriptionBrandMark` and the target description still handle it — but there is
     * no setup screen to send somebody to for a product that can no longer be scheduled.
     */
    expect(setupRouteFor('airtime')).toBeNull();
    expect(setupRouteFor('data')).toBeNull();
  });

  it('resolves nothing for a kind it cannot pay', () => {
    // Including the legacy rows, whose kind is null. Those are refused by the biller, not routed.
    expect(setupRouteFor(null)).toBeNull();
    expect(setupRouteFor(undefined)).toBeNull();
    expect(setupRouteFor('')).toBeNull();
    expect(setupRouteFor('netflix')).toBeNull();
  });
});

describe('billing attempts', () => {
  it('labels known outcomes and humanises unknown ones', () => {
    expect(attemptOutcomeLabel('CHARGED')).toBe('Charged');
    expect(attemptOutcomeLabel('INSUFFICIENT_FUNDS')).toBe('Insufficient funds');
    expect(attemptOutcomeLabel('WEIRD_STATE')).toBe('Weird state');
  });
  it('treats only CHARGED as a success', () => {
    expect(attemptSucceeded('CHARGED')).toBe(true);
    expect(attemptSucceeded('charged')).toBe(true);
    expect(attemptSucceeded('FAILED')).toBe(false);
  });
});
