import { describe, expect, it } from 'vitest';
import { quoteDiscount, type DiscountRules } from '@workspace/money-rules';

import { discountBadge } from '../discountLogic';

/*
 * The badge wording is mobile product copy and is allowed to differ from web. The AMOUNT it
 * describes is not copy: it comes from the shared quoteDiscount, tested in @workspace/money-rules.
 */
const RULES: DiscountRules = {
  airtime: { MTN: 2, AIRTEL: 3 },
  data: { 'mtn-1.5gb-30': 20 },
  cable: { DSTV: 50, 'DSTV:compact': 75 },
  electricity: { IKEJA: 10 },
};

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
