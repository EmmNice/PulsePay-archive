import { describe, expect, it } from 'vitest';
import {
  attemptOutcomeLabel,
  attemptRowMeta,
  attemptSucceeded,
  canCancel,
  canResume,
  frequencyLabel,
  setupRouteFor,
  SUBSCRIPTION_SETUP_ROUTES,
  subscriptionChargeDisplay,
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


/* ── The price mismatch, labelled rather than forced ──────────────────────────── */

describe('subscriptionChargeDisplay', () => {
  /*
   * The reported figures. The subscription card showed ₦4,400.00 and the billing history under it
   * showed ₦4,600.00 — the stored PACKAGE price, and what was actually debited once the ₦200
   * convenience fee was added. Both were real, and neither was labelled.
   */
  const money = (n: number) => `₦${n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const REPORTED = {
    amount: '4400.00',
    displayConvenienceFee: '200.00',
    displayExpectedTotal: '4600.00',
  };

  it('leads with the total and names the two parts it is made of', () => {
    expect(subscriptionChargeDisplay(REPORTED, money)).toEqual({
      headline: '₦4,600.00',
      caption: 'Expected: ₦4,400.00 package + ₦200.00 fee',
    });
  });

  it('does not make the two numbers agree — both figures survive, labelled', () => {
    /*
     * The whole approach. Collapsing them would either hide a fee the customer paid (₦4,400 as the
     * charge) or misstate what the package costs (₦4,600 as the price).
     */
    const shown = subscriptionChargeDisplay(REPORTED, money);
    expect(shown.headline).toContain('4,600.00');
    expect(shown.caption).toContain('4,400.00');
    expect(shown.caption).toContain('200.00');
  });

  it('says "Expected", because the stored base can drift from the live package price', () => {
    /*
     * Not pedantry. For cable and data the engine re-prices the package from the provider's
     * catalogue every cycle and never writes the new base back to the row, so the stored amount is
     * last cycle's base. Promising this figure as exact would be a promise we cannot keep.
     */
    expect(subscriptionChargeDisplay(REPORTED, money).caption).toMatch(/^Expected:/);
  });

  it('falls back to today’s behaviour when the server sends no fee fields', () => {
    // An older server. One unqualified figure, and no caption at all.
    expect(subscriptionChargeDisplay({ amount: '4400.00' }, money)).toEqual({
      headline: '₦4,400.00',
      caption: null,
    });
  });

  it('shows one figure and no empty caption when there is no fee', () => {
    /*
     * The server omits both fields for a zero fee rather than sending "0.00", so this is the same
     * branch — asserted separately because "a caption reading 'Expected: ₦4,400.00 package + ₦0.00
     * fee'" is the obvious wrong answer here, and an empty caption line is the other one.
     */
    for (const row of [
      { amount: '4400.00', displayConvenienceFee: null, displayExpectedTotal: null },
      { amount: '4400.00', displayConvenienceFee: undefined, displayExpectedTotal: undefined },
    ]) {
      expect(subscriptionChargeDisplay(row, money).caption).toBeNull();
      expect(subscriptionChargeDisplay(row, money).headline).toBe('₦4,400.00');
    }
  });

  it('falls back rather than rendering a breakdown it cannot stand behind', () => {
    /*
     * The stored amount is a real number a customer can act on; a half-parsed total is not. Every
     * one of these keeps the old headline rather than showing a figure derived from nonsense.
     */
    const bad = [
      { ...REPORTED, displayExpectedTotal: 'abc' },
      { ...REPORTED, displayConvenienceFee: 'abc' },
      { ...REPORTED, displayConvenienceFee: '0.00' },
      { ...REPORTED, displayConvenienceFee: '-200.00' },
      { ...REPORTED, displayExpectedTotal: '0.00' },
      { ...REPORTED, amount: 'abc' },
      { ...REPORTED, amount: '0' },
      // Only one half of the pair arrived — a breakdown cannot be built from it.
      { amount: '4400.00', displayExpectedTotal: '4600.00' },
      { amount: '4400.00', displayConvenienceFee: '200.00' },
    ];
    for (const row of bad) {
      const shown = subscriptionChargeDisplay(row as any, money);
      expect(shown.caption, JSON.stringify(row)).toBeNull();
    }
  });

  it('formats every figure through the caller’s money formatter', () => {
    // So the caption cannot render an unformatted number next to a formatted one.
    const shown = subscriptionChargeDisplay(REPORTED, (n) => `<${n}>`);
    expect(shown.headline).toBe('<4600>');
    expect(shown.caption).toBe('Expected: <4400> package + <200> fee');
  });
});

/* ── The billing-history row no longer leaks the retry counter ────────────────── */

describe('attemptRowMeta', () => {
  /*
   * It read "attempt 1 · 9 Sept 2026". `attempt` is the dunning ladder's retry counter — meaningless
   * to the reader, and "attempt 1" faintly implies trouble on a row for a payment that worked first
   * time.
   */
  const when = () => '9 Sep 2026';

  it('reads as the outcome and the date for a charged attempt', () => {
    expect(attemptRowMeta({ outcome: 'CHARGED', at: '2026-09-09T10:00:00Z' }, when)).toBe(
      'Successful · 9 Sep 2026',
    );
  });

  it('never words a failed or pending attempt as successful', () => {
    /*
     * The assertion that matters most. Hardcoding "Successful" would satisfy the reported complaint
     * and tell a customer their bill was paid when it was not — a far worse defect than the counter.
     */
    for (const outcome of [
      'FAILED',
      'INSUFFICIENT_FUNDS',
      'RETRY_SCHEDULED',
      'SUSPENDED',
      'SKIPPED',
    ]) {
      const line = attemptRowMeta({ outcome, at: '2026-09-09T10:00:00Z' }, when);
      expect(line.toLowerCase(), outcome).not.toContain('success');
      expect(line, outcome).toContain('9 Sep 2026');
    }
  });

  it('gives each unsuccessful outcome its own honest wording', () => {
    // A single "Didn't go through" for all of them would lose the one thing that is actionable.
    const lines = ['FAILED', 'INSUFFICIENT_FUNDS', 'RETRY_SCHEDULED', 'SUSPENDED', 'SKIPPED'].map(
      (outcome) => attemptRowMeta({ outcome, at: '2026-09-09T10:00:00Z' }, when),
    );
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines[1]).toContain('not enough funds');
  });

  it('does not print the retry counter, even when it is on the row', () => {
    const line = attemptRowMeta(
      { outcome: 'CHARGED', at: '2026-09-09T10:00:00Z', attempt: 3 } as any,
      when,
    );
    expect(line).not.toMatch(/attempt/i);
    expect(line).not.toContain('3');
  });

  it('never renders a success word for an outcome the engine has not shipped yet', () => {
    // A new enum value must degrade to the humanised label, not to "Successful".
    expect(attemptRowMeta({ outcome: 'WEIRD_STATE', at: '2026-09-09T10:00:00Z' }, when)).toBe(
      'Weird state · 9 Sep 2026',
    );
  });

  it('drops the separator rather than trailing it when the date is unusable', () => {
    // `formatReadableDate` returns '' for an unparseable value instead of "Invalid Date".
    expect(attemptRowMeta({ outcome: 'CHARGED', at: 'nonsense' }, () => '')).toBe('Successful');
  });
});
