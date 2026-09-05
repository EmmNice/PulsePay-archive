/**
 * The utility charge: base + fee, in the direction the server actually charges.
 *
 * ## The bug these tests exist for
 *
 * The cable screen ran every package through `quoteDiscount`, which SUBTRACTS. A ₦2,150
 * DSTV Padi package with a ₦200 rule rendered "₦2,150 · pay ₦1,950" behind a green
 * "Save ₦200" pill, then posted `amount: "2150"` — and the server debited ₦2,150 plus the
 * convenience fee. Nobody was ever charged ₦1,950.
 *
 * Two stacked mistakes: cable and electricity never had a discount at all (only airtime
 * and data do), and the real utility knob is a fee that is ADDED. So the sign was wrong
 * AND the setting was the wrong setting.
 *
 * The examples below use the real package prices from app/cable.tsx so the arithmetic is
 * checked against the figures a customer actually sees.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { canQuoteTotal, utilityCharge, utilityFeeRows } from '../utilityFee';

describe('utilityCharge adds the fee', () => {
  it('adds a ₦200 fee to the real DSTV package prices', () => {
    // Padi 2150 → 2350, Yanga 2950 → 3150, Confam 5300 → 5500.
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
    /*
     * The server clamps identically (`Math.max(0, toKobo(fee || 0))`). A client that
     * rendered a negative fee would be back to displaying a saving — precisely the defect
     * this module replaced.
     */
    expect(utilityCharge(2150, -200)).toEqual({ base: 2150, fee: 0, total: 2150 });
  });

  it('ignores a non-finite or missing fee', () => {
    expect(utilityCharge(2150, Number.NaN).total).toBe(2150);
    expect(utilityCharge(2150, null).total).toBe(2150);
    expect(utilityCharge(2150, undefined).total).toBe(2150);
  });

  it('computes in kobo, so a fractional fee cannot drift from the debit', () => {
    /*
     * The server sums integer kobo precisely so the total cannot land a kobo away from the
     * figures it records separately. 0.1 + 0.2 !== 0.3 in floats, and a payment screen a
     * kobo off the debit is indistinguishable from a pricing bug.
     */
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
    /*
     * `null` means "could not read it", which is NOT zero. The server adds the fee
     * regardless of whether the client's fetch succeeded, so quoting the base as the total
     * would understate the debit — the original defect in a new place.
     */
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
    // In a list where every row is the same weight, the total is just another line — and
    // it is the only figure the customer is actually agreeing to.
    expect(rows[2].strong).toBe(true);
    expect(rows[0].strong).toBeUndefined();
  });

  it('still shows a fee row when the fee is zero', () => {
    /*
     * The old sheet hardcoded a single `Fee: Free` row, which was true only while the fee
     * was disabled and became a lie the moment it was switched on. A row that is always
     * present and always true teaches the customer where the fee appears, so its absence
     * means something.
     */
    const free = utilityFeeRows(utilityCharge(2150, 0), { base: 'Package price' });
    expect(free[1].label).toBe('Service fee');
    expect(free[1].value).toBe('Free');
    expect(free[1].muted).toBe(true);
    expect(free[2].value).toBe('₦2,150');
  });
});

/**
 * Source with comments removed.
 *
 * These assertions check what the code DOES, and the code is now surrounded by comments
 * explaining the bug it replaced — comments that necessarily name `quoteDiscount`, quote
 * the old "· pay ₦1,950" string, and mention `discountKind`. A naive `toContain` matches
 * that prose and fails on a correct file, which is exactly what happened when these were
 * first written. Stripping comments keeps the assertion about behaviour instead of
 * forbidding the explanation of it.
 */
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
    // Passing one is what made the sheet advertise a saving nobody would honour.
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
    /*
     * A package list is a menu, and a menu shows what a thing costs. The itemised
     * breakdown belongs on the confirmation sheet, where the customer is deciding rather
     * than browsing.
     */
    expect(cable).not.toContain('packageBadge');
    // The second figure the row used to append after the face value.
    expect(cable).not.toMatch(/pay ₦\$\{/);
    expect(cable).toContain('canQuoteTotal(utilityFee.fee) ? charge.total : p.amount');
  });

  it('the cable screen still posts the BASE amount, not the total', () => {
    /*
     * Load bearing. The server adds the fee itself, so posting the total would charge the
     * fee twice — ₦2,550 for a ₦2,150 package with a ₦200 fee. It would also change what
     * is VENDED, since the route passes `amount` to the provider.
     */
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
    // The server adds the fee whether or not the client read it, so offering
    // "Confirm & Pay ₦2,150" for a ₦2,350 debit would be the original bug in a new hat.
    expect(sheet).toContain('utilityFeeUnavailable ? (');
    expect(sheet).toContain('checkout-fee-error');
    expect(sheet).toContain('checkout-fee-retry');
  });

  it('bases the headline and the CTA on the total, not the base', () => {
    expect(sheet).toContain('const payable = charge ? charge.total');
  });

  it('keeps the discount path for the products that really have one', () => {
    // Airtime and data discounts are real and server-applied. This change must not have
    // removed them along with the phantom cable one.
    expect(sheetCode).toContain('quoteDiscount(');
    expect(sheet).toContain('checkout-saving');
  });
});
