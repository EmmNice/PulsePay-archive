/**
 * The displayed discount must match the charged one.
 *
 * The server quotes and applies the real discount; this module only decides what the
 * checkout sheet SAYS. That split protects the price — a tampered client cannot change
 * what it is charged — but it creates the one failure mode worth testing hard: the
 * screen promising a saving the server does not give, which is worse than showing no
 * discount at all.
 *
 * So these mirror `api-server/src/__tests__/billerDiscounts.test.ts` case for case,
 * including the clamps. If the two ever diverge, one of the two suites fails.
 */
import { describe, expect, it } from 'vitest';
import { discountBadge, quoteDiscount, type DiscountRules } from '../discountLogic';

const RULES: DiscountRules = {
  airtime: { MTN: 2, AIRTEL: 3 },
  data: { 'mtn-1.5gb-30': 20 },
  cable: { DSTV: 50, 'DSTV:compact': 75 },
  electricity: { IKEJA: 10 },
};

describe('airtime — percent per network', () => {
  it('matches the worked example: ₦1,000 at 2% → pay ₦980', () => {
    const q = quoteDiscount({ kind: 'airtime', faceValue: 1000, biller: 'MTN', rules: RULES });
    expect(q.discount).toBe(20);
    expect(q.payable).toBe(980);
    expect(q.percent).toBe(2);
  });

  it('uses each network’s own rate', () => {
    expect(quoteDiscount({ kind: 'airtime', faceValue: 1000, biller: 'AIRTEL', rules: RULES }).payable).toBe(970);
  });

  it('shows no discount for a network with no rule', () => {
    const q = quoteDiscount({ kind: 'airtime', faceValue: 500, biller: 'GLO', rules: RULES });
    expect(q.discount).toBe(0);
    expect(q.payable).toBe(500);
  });

  it('matches the network however it is cased', () => {
    for (const biller of ['MTN', 'mtn', ' Mtn ']) {
      expect(quoteDiscount({ kind: 'airtime', faceValue: 100, biller, rules: RULES }).discount, biller).toBe(2);
    }
  });

  it('keeps the kobo, and always sums back to the face value', () => {
    for (const amount of [50, 99, 101, 333, 1050, 1234.56]) {
      const q = quoteDiscount({ kind: 'airtime', faceValue: amount, biller: 'MTN', rules: RULES });
      expect(q.discount + q.payable, String(amount)).toBeCloseTo(q.faceValue, 2);
    }
  });
});

describe('flat rules', () => {
  it('takes a flat amount off a data plan', () => {
    const q = quoteDiscount({
      kind: 'data',
      faceValue: 1200,
      biller: 'MTN',
      planId: 'mtn-1.5gb-30',
      rules: RULES,
    });
    expect(q.discount).toBe(20);
    expect(q.payable).toBe(1180);
    expect(q.percent).toBeNull();
  });

  it('prefers the plan-specific rule over the biller-wide one', () => {
    expect(
      quoteDiscount({ kind: 'cable', faceValue: 9000, biller: 'DSTV', planId: 'compact', rules: RULES }).discount,
    ).toBe(75);
  });

  it('falls back to the biller-wide rule', () => {
    expect(
      quoteDiscount({ kind: 'cable', faceValue: 2950, biller: 'DSTV', planId: 'yanga', rules: RULES }).discount,
    ).toBe(50);
  });

  it('discounts electricity by disco', () => {
    expect(quoteDiscount({ kind: 'electricity', faceValue: 2000, biller: 'IKEJA', rules: RULES }).payable).toBe(1990);
  });
});

describe('the clamps, mirrored from the server', () => {
  it('never shows a discount that reaches the face value', () => {
    const q = quoteDiscount({ kind: 'electricity', faceValue: 10, biller: 'IKEJA', rules: RULES });
    expect(q.payable).toBeGreaterThan(0);
    expect(q.discount).toBeLessThan(10);
  });

  it('never shows a negative total', () => {
    const q = quoteDiscount({ kind: 'data', faceValue: 5, planId: 'p', rules: { data: { p: 500 } } });
    expect(q.payable).toBeGreaterThan(0);
  });

  it('clamps a percentage above 100', () => {
    const q = quoteDiscount({ kind: 'airtime', faceValue: 1000, biller: 'MTN', rules: { airtime: { MTN: 200 } } });
    expect(q.percent).toBe(100);
    expect(q.payable).toBeGreaterThan(0);
  });

  it('ignores a negative rule', () => {
    expect(
      quoteDiscount({ kind: 'airtime', faceValue: 1000, biller: 'MTN', rules: { airtime: { MTN: -5 } } }).discount,
    ).toBe(0);
  });

  it('is total — nothing yields NaN', () => {
    for (const faceValue of [0, -100, NaN, Infinity]) {
      const q = quoteDiscount({ kind: 'airtime', faceValue, biller: 'MTN', rules: RULES });
      expect(Number.isFinite(q.payable), String(faceValue)).toBe(true);
      expect(q.discount).toBe(0);
    }
  });

  it('charges face value with no rules configured', () => {
    // What an unconfigured deployment must show.
    const q = quoteDiscount({ kind: 'airtime', faceValue: 1000, biller: 'MTN' });
    expect(q.discount).toBe(0);
    expect(q.payable).toBe(1000);
  });
});

describe('the plan badge', () => {
  it('reads as a percentage for airtime', () => {
    expect(discountBadge(quoteDiscount({ kind: 'airtime', faceValue: 1000, biller: 'MTN', rules: RULES }))).toBe('Save 2%');
  });

  it('reads as naira for a flat rule', () => {
    expect(
      discountBadge(quoteDiscount({ kind: 'data', faceValue: 1200, planId: 'mtn-1.5gb-30', rules: RULES })),
    ).toBe('Save ₦20');
  });

  it('is null when there is no discount, so no empty badge frame renders', () => {
    expect(discountBadge(quoteDiscount({ kind: 'airtime', faceValue: 1000, biller: 'GLO', rules: RULES }))).toBeNull();
  });
});
