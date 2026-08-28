import { describe, it, expect } from 'vitest';
import { computeFundPreview, formatCardAmount, type CardFx } from '../cardFx';

const baseFx: CardFx = {
  baseRate: 1650,
  effectiveRate: 1674.75, // 1650 * 1.015
  markupRate: 0.015,
  spreadIncluded: true,
  isActive: true,
  minFundNgn: 1000,
  maxFundNgn: 500000,
  display: '₦1,674.75 / $1',
};

describe('computeFundPreview', () => {
  it('returns null when there is no rate loaded yet', () => {
    expect(computeFundPreview(null, 5000)).toBeNull();
    expect(computeFundPreview(undefined, 5000)).toBeNull();
  });

  it('returns null for a non-positive or non-finite amount — nothing to preview', () => {
    expect(computeFundPreview(baseFx, 0)).toBeNull();
    expect(computeFundPreview(baseFx, -100)).toBeNull();
    expect(computeFundPreview(baseFx, NaN)).toBeNull();
  });

  it('converts NGN to USD at the effective rate, rounded to 2dp', () => {
    const preview = computeFundPreview(baseFx, 10000);
    // 10000 / 1674.75 = 5.9686... -> 5.97
    expect(preview?.amountUsd).toBeCloseTo(5.97, 2);
    expect(preview?.acceptable).toBe(true);
  });

  it('flags an amount below the configured minimum', () => {
    const preview = computeFundPreview(baseFx, 500);
    expect(preview?.belowMin).toBe(true);
    expect(preview?.acceptable).toBe(false);
  });

  it('flags an amount above the configured maximum', () => {
    const preview = computeFundPreview(baseFx, 600000);
    expect(preview?.aboveMax).toBe(true);
    expect(preview?.acceptable).toBe(false);
  });

  it('flags an amount that rounds to $0.00 as tooSmall', () => {
    // A rate high enough that even the minimum-allowed NGN amount rounds to
    // $0.00 — exercised directly rather than relying on min/max coincidentally
    // producing it.
    const highRateFx: CardFx = { ...baseFx, effectiveRate: 999_999_999, minFundNgn: null, maxFundNgn: null };
    const preview = computeFundPreview(highRateFx, 1);
    expect(preview?.tooSmall).toBe(true);
    expect(preview?.acceptable).toBe(false);
  });

  it('is not acceptable when FX funding is inactive, even for an otherwise valid amount', () => {
    const inactiveFx: CardFx = { ...baseFx, isActive: false };
    const preview = computeFundPreview(inactiveFx, 10000);
    expect(preview?.acceptable).toBe(false);
  });

  it('treats null min/max as "no bound" rather than "always violated"', () => {
    const noBoundsFx: CardFx = { ...baseFx, minFundNgn: null, maxFundNgn: null };
    const preview = computeFundPreview(noBoundsFx, 10);
    expect(preview?.belowMin).toBe(false);
    expect(preview?.aboveMax).toBe(false);
  });
});


describe('formatCardAmount', () => {
  it('uses a dollar sign for a USD card', () => {
    expect(formatCardAmount(2.18, 'USD')).toBe('$2.18');
  });

  it('uses a naira sign for an NGN card', () => {
    expect(formatCardAmount(2.18, 'NGN')).toBe('₦2.18');
  });

  it('is case-insensitive about the currency code', () => {
    expect(formatCardAmount(5, 'usd')).toBe('$5.00');
    expect(formatCardAmount(5, 'ngn')).toBe('₦5.00');
  });

  it('always shows two decimal places', () => {
    expect(formatCardAmount(1000, 'NGN')).toBe('₦1,000.00');
    expect(formatCardAmount(0, 'USD')).toBe('$0.00');
  });

  it('does NOT fall back to naira for an unknown or missing currency', () => {
    // The original bug was labelling everything naira. An unknown currency must
    // show its code rather than guess a symbol.
    expect(formatCardAmount(2.18, 'GBP')).toBe('GBP 2.18');
    expect(formatCardAmount(2.18, undefined)).toBe('2.18');
  });

  it('treats a non-finite amount as zero rather than rendering NaN', () => {
    expect(formatCardAmount(NaN, 'USD')).toBe('$0.00');
  });
});
