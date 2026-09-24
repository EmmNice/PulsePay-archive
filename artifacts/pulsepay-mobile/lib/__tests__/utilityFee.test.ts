import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { canQuoteTotal, utilityCharge, utilityFeeRows } from '../utilityFee';

describe('utilityCharge adds the fee', () => {
  it('adds a ₦200 fee to the real DSTV package prices', () => {
    expect(utilityCharge(2150, 200).total).toBe(2350);
    expect(utilityCharge(2950, 200).total).toBe(3150);
    expect(utilityCharge(5300, 200).total).toBe(5500);
  });

  it('never produces a total below the base — the whole point', () => {
    for (const base of [500, 1100, 2150, 9000, 24500]) {
      for (const fee of [0, 50, 100, 200]) {
        expect(utilityCharge(base, fee).total).toBeGreaterThanOrEqual(base);
      }
    }
  });

  it('itemises the parts so a sheet can show them separately', () => {
    expect(utilityCharge(2150, 200)).toEqual({ base: 2150, fee: 200, total: 2350 });
  });

  it('leaves the total equal to the base when the fee is off', () => {
    expect(utilityCharge(2150, 0)).toEqual({ base: 2150, fee: 0, total: 2150 });
  });

  it('treats a negative fee as zero rather than as a discount', () => {
    expect(utilityCharge(2150, -200)).toEqual({ base: 2150, fee: 0, total: 2150 });
  });

  it('ignores a non-finite or missing fee', () => {
    expect(utilityCharge(2150, Number.NaN).total).toBe(2150);
    expect(utilityCharge(2150, null).total).toBe(2150);
    expect(utilityCharge(2150, undefined).total).toBe(2150);
  });

  it('computes in kobo, so a fractional fee cannot drift from the debit', () => {
    expect(utilityCharge(1000.1, 0.2).total).toBe(1000.3);
    expect(utilityCharge(2150.55, 100.05).total).toBe(2250.6);
  });

  it('floors a nonsense base at zero rather than propagating it', () => {
    expect(utilityCharge(-50, 200).total).toBe(200);
    expect(utilityCharge(Number.NaN, 200).base).toBe(0);
  });
});

describe('canQuoteTotal', () => {
  it('accepts a known fee, including zero', () => {
    expect(canQuoteTotal(0)).toBe(true);
    expect(canQuoteTotal(200)).toBe(true);
  });

  it('rejects an unknown fee, so a total is never guessed', () => {
    expect(canQuoteTotal(null)).toBe(false);
    expect(canQuoteTotal(undefined)).toBe(false);
    expect(canQuoteTotal(Number.NaN)).toBe(false);
  });
});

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

  it('keeps the discount path for the products that really have one', () => {
    expect(sheetCode).toContain('quoteDiscount(');
    expect(sheet).toContain('checkout-saving');
  });
});
