import { describe, expect, it } from 'vitest';
import {
  attemptOutcomeLabel,
  attemptSucceeded,
  buildCreatePayload,
  canCancel,
  canResume,
  datePresetOptions,
  frequencyLabel,
  MAX_SUBSCRIPTION_AMOUNT,
  subscriptionStatusPresentation,
  validateSubscriptionDraft,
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

describe('validateSubscriptionDraft', () => {
  const base = { name: 'Netflix', amount: '2500', frequency: 'monthly', nextPaymentDate: NOW };

  it('accepts a well-formed draft', () => {
    expect(validateSubscriptionDraft(base, NOW).valid).toBe(true);
  });

  it('rejects an empty or over-long name', () => {
    expect(validateSubscriptionDraft({ ...base, name: '  ' }, NOW).errors.name).toBeDefined();
    expect(validateSubscriptionDraft({ ...base, name: 'x'.repeat(121) }, NOW).errors.name).toBeDefined();
  });

  it('enforces the amount pattern and bounds', () => {
    expect(validateSubscriptionDraft({ ...base, amount: '12.345' }, NOW).errors.amount).toBeDefined();
    expect(validateSubscriptionDraft({ ...base, amount: 'abc' }, NOW).errors.amount).toBeDefined();
    expect(validateSubscriptionDraft({ ...base, amount: '0' }, NOW).errors.amount).toBeDefined();
    expect(validateSubscriptionDraft({ ...base, amount: String(MAX_SUBSCRIPTION_AMOUNT + 1) }, NOW).errors.amount).toBeDefined();
    expect(validateSubscriptionDraft({ ...base, amount: '1500.50' }, NOW).errors.amount).toBeUndefined();
  });

  it('rejects an unsupported frequency', () => {
    expect(validateSubscriptionDraft({ ...base, frequency: 'daily' }, NOW).errors.frequency).toBeDefined();
  });

  it('rejects a past date but allows today', () => {
    const yesterday = new Date('2026-08-17T12:00:00.000Z');
    expect(validateSubscriptionDraft({ ...base, nextPaymentDate: yesterday }, NOW).errors.nextPaymentDate).toBeDefined();
    // Same calendar day, earlier clock time, still counts as today.
    const earlierToday = new Date('2026-08-18T06:00:00.000Z');
    expect(validateSubscriptionDraft({ ...base, nextPaymentDate: earlierToday }, NOW).errors.nextPaymentDate).toBeUndefined();
  });

  it('rejects an unparseable date', () => {
    expect(validateSubscriptionDraft({ ...base, nextPaymentDate: 'not-a-date' }, NOW).errors.nextPaymentDate).toBeDefined();
  });
});

describe('buildCreatePayload', () => {
  it('lowercases and trims the name and emits an ISO date', () => {
    const payload = buildCreatePayload({
      name: '  Netflix  ',
      amount: ' 2500 ',
      frequency: 'monthly',
      nextPaymentDate: NOW,
    });
    expect(payload.name).toBe('netflix');
    expect(payload.amount).toBe('2500');
    expect(payload.frequency).toBe('monthly');
    expect(payload.nextPaymentDate).toBe(NOW.toISOString());
  });
});

describe('datePresetOptions', () => {
  it('offers forward presets starting today', () => {
    const presets = datePresetOptions(NOW);
    expect(presets.map((p) => p.label)).toEqual([
      'Today',
      'Tomorrow',
      'In 3 days',
      'In 1 week',
      'In 2 weeks',
      'In 1 month',
    ]);
    // Every preset is today or later.
    const startOfToday = new Date(2026, 7, 18).getTime();
    for (const p of presets) {
      expect(new Date(p.value).getTime()).toBeGreaterThanOrEqual(startOfToday);
    }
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
