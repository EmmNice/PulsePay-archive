import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { utilityCharge } from '@workspace/money-rules';

import { utilityFeeRows } from '../utilityFee';

/*
 * utilityCharge and canQuoteTotal are tested where they now live, in @workspace/money-rules. What
 * remains here is mobile's own: the itemised rows the sheet renders, and the screens' wiring.
 */
describe('utilityFeeRows', () => {
  const rows = utilityFeeRows(utilityCharge(2150, 200), {
    base: 'Package price',
    fee: 'Service fee',
    total: 'Total payable',
  });

  it('reads price, fee, total in that order', () => {
    expect(rows.map((r) => r.label)).toEqual(['Package price', 'Service fee', 'Total payable']);
  });

  it('formats naira with thousands separators', () => {
    expect(rows[0].value).toBe('₦2,150');
    expect(rows[1].value).toBe('₦200');
    expect(rows[2].value).toBe('₦2,350');
  });

  it('marks the total as the emphasised row', () => {
    expect(rows[2].strong).toBe(true);
    expect(rows[0].strong).toBeUndefined();
  });

  it('still shows a fee row when the fee is zero', () => {
    const free = utilityFeeRows(utilityCharge(2150, 0), { base: 'Package price' });
    expect(free[1].label).toBe('Service fee');
    expect(free[1].value).toBe('Free');
    expect(free[1].muted).toBe(true);
    expect(free[2].value).toBe('₦2,150');
  });
});

function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

describe('the cable and electricity screens no longer display a discount', () => {
  const cable = code(readFileSync(join(import.meta.dirname, '..', '..', 'app', 'cable.tsx'), 'utf8'));
  const electricity = code(
    readFileSync(join(import.meta.dirname, '..', '..', 'app', 'electricity.tsx'), 'utf8'),
  );

  it('neither screen imports the discount logic', () => {
    for (const [name, src] of [['cable', cable], ['electricity', electricity]] as const) {
      expect(src, name).not.toContain('@/lib/discountLogic');
      expect(src, name).not.toContain('@/hooks/useDiscountRules');
      expect(src, name).not.toContain('quoteDiscount(');
      expect(src, name).not.toContain('discountBadge(');
    }
  });

  it('neither screen passes a discount kind to the checkout sheet', () => {
    expect(cable).not.toMatch(/discountKind=/);
    expect(electricity).not.toMatch(/discountKind=/);
    expect(cable).not.toMatch(/discountBiller=/);
    expect(electricity).not.toMatch(/discountBiller=/);
  });

  it('neither screen hardcodes a "Free" fee row any more', () => {
    expect(cable).not.toContain("value: 'Free'");
    expect(electricity).not.toContain("value: 'Free'");
  });

  it('both screens feed the sheet a real fee and a retry', () => {
    for (const [name, src] of [['cable', cable], ['electricity', electricity]] as const) {
      expect(src, name).toContain('utilityFee={canQuoteTotal(utilityFee.fee) ? utilityFee.fee : undefined}');
      expect(src, name).toContain('utilityFeeUnavailable={utilityFee.unavailable}');
      expect(src, name).toContain('onRetryUtilityFee={utilityFee.refetch}');
    }
  });

  it('the cable package list shows one price and no badge', () => {
    expect(cable).not.toContain('packageBadge');
    expect(cable).not.toMatch(/pay ₦\$\{/);
    expect(cable).toContain('canQuoteTotal(utilityFee.fee) ? charge.total : p.amount');
  });

  it('the cable screen still posts the BASE amount, not the total', () => {
    expect(cable).toContain('amount: String(planAmount)');
    expect(cable).not.toContain('amount: String(charge.total)');
  });
});

describe('the checkout sheet blocks a payment it cannot price', () => {
  const sheet = readFileSync(
    join(import.meta.dirname, '..', '..', 'components', 'CheckoutSheet.tsx'),
    'utf8',
  );
  const sheetCode = code(sheet);

  it('hides the confirm button when the fee is unavailable', () => {
    expect(sheet).toContain('utilityFeeUnavailable ? (');
    expect(sheet).toContain('checkout-fee-error');
    expect(sheet).toContain('checkout-fee-retry');
  });

  it('bases the headline and the CTA on the total, not the base', () => {
    expect(sheet).toContain('const payable = charge ? charge.total');
  });

  it('shows airtime and data cashback, quoted by the server, instead of a discount', () => {
    expect(sheetCode).not.toContain('quoteDiscount(');
    expect(sheetCode).toContain('/api/cashback/quote');
    expect(sheet).toContain('checkout-cashback');
  });
});
