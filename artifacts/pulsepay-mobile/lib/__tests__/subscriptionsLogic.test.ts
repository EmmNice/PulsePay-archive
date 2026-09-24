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
  it('offers exactly the kinds the server will SCHEDULE', () => {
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
    expect(setupRouteFor('cable')?.route).toBe('/cable');
    expect(setupRouteFor('CABLE')?.route).toBe('/cable');
    expect(setupRouteFor('  electricity  ')?.route).toBe('/electricity');
    expect(setupRouteFor('airtime')).toBeNull();
    expect(setupRouteFor('data')).toBeNull();
  });

  it('resolves nothing for a kind it cannot pay', () => {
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

describe('subscriptionChargeDisplay', () => {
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
    const shown = subscriptionChargeDisplay(REPORTED, money);
    expect(shown.headline).toContain('4,600.00');
    expect(shown.caption).toContain('4,400.00');
    expect(shown.caption).toContain('200.00');
  });

  it('says "Expected", because the stored base can drift from the live package price', () => {
    expect(subscriptionChargeDisplay(REPORTED, money).caption).toMatch(/^Expected:/);
  });

  it('falls back to today’s behaviour when the server sends no fee fields', () => {
    expect(subscriptionChargeDisplay({ amount: '4400.00' }, money)).toEqual({
      headline: '₦4,400.00',
      caption: null,
    });
  });

  it('shows one figure and no empty caption when there is no fee', () => {
    for (const row of [
      { amount: '4400.00', displayConvenienceFee: null, displayExpectedTotal: null },
      { amount: '4400.00', displayConvenienceFee: undefined, displayExpectedTotal: undefined },
    ]) {
      expect(subscriptionChargeDisplay(row, money).caption).toBeNull();
      expect(subscriptionChargeDisplay(row, money).headline).toBe('₦4,400.00');
    }
  });

  it('falls back rather than rendering a breakdown it cannot stand behind', () => {
    const bad = [
      { ...REPORTED, displayExpectedTotal: 'abc' },
      { ...REPORTED, displayConvenienceFee: 'abc' },
      { ...REPORTED, displayConvenienceFee: '0.00' },
      { ...REPORTED, displayConvenienceFee: '-200.00' },
      { ...REPORTED, displayExpectedTotal: '0.00' },
      { ...REPORTED, amount: 'abc' },
      { ...REPORTED, amount: '0' },
      { amount: '4400.00', displayExpectedTotal: '4600.00' },
      { amount: '4400.00', displayConvenienceFee: '200.00' },
    ];
    for (const row of bad) {
      const shown = subscriptionChargeDisplay(row as any, money);
      expect(shown.caption, JSON.stringify(row)).toBeNull();
    }
  });

  it('formats every figure through the caller’s money formatter', () => {
    const shown = subscriptionChargeDisplay(REPORTED, (n) => `<${n}>`);
    expect(shown.headline).toBe('<4600>');
    expect(shown.caption).toBe('Expected: <4400> package + <200> fee');
  });
});

describe('attemptRowMeta', () => {
  const when = () => '9 Sep 2026';

  it('reads as the outcome and the date for a charged attempt', () => {
    expect(attemptRowMeta({ outcome: 'CHARGED', at: '2026-09-09T10:00:00Z' }, when)).toBe(
      'Successful · 9 Sep 2026',
    );
  });

  it('never words a failed or pending attempt as successful', () => {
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
    expect(attemptRowMeta({ outcome: 'WEIRD_STATE', at: '2026-09-09T10:00:00Z' }, when)).toBe(
      'Weird state · 9 Sep 2026',
    );
  });

  it('drops the separator rather than trailing it when the date is unusable', () => {
    expect(attemptRowMeta({ outcome: 'CHARGED', at: 'nonsense' }, () => '')).toBe('Successful');
  });
});
