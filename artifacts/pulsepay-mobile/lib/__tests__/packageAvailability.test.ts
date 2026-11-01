// Unavailable bill packages are listed with a reason instead of disappearing. The storefront sends
// `purchasable` and `unavailableReason` for every product. The copy must never name a vendor (the
// customer buys from PulsePay) or reveal how the catalogue is configured.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isPackagePurchasable,
  packageUnavailableLabel,
  type PackageUnavailableReason,
} from '../packageAvailability';

const ALL_REASONS: PackageUnavailableReason[] = [
  'UNKNOWN_BILLER',
  'UNKNOWN_PRODUCT',
  'PRODUCT_DISABLED',
  'BILLER_DISABLED',
  'NOT_MAPPED',
  'PRICE_UNAVAILABLE',
  'PRODUCT_WITHDRAWN',
  'PRICE_CHANGED',
  'RETAIL_PRICE_UNSET',
];

describe('whether a package can be bought', () => {
  it('accepts a priced, purchasable package', () => {
    expect(isPackagePurchasable({ purchasable: true, amount: 7900 })).toBe(true);
  });

  it('refuses one the server marked unpurchasable, even with a price', () => {
    expect(isPackagePurchasable({ purchasable: false, amount: 7900 })).toBe(false);
  });

  it('refuses one with no price, even if the server did not say so', () => {
    // A row with no amount cannot be totalled, quoted or confirmed; it would render "₦NaN".
    expect(isPackagePurchasable({ purchasable: true, amount: null })).toBe(false);
    expect(isPackagePurchasable({ purchasable: true })).toBe(false);
    expect(isPackagePurchasable({ purchasable: true, amount: Number.NaN })).toBe(false);
  });

  it('treats a missing purchasable flag as permissive, so an older server still sells', () => {
    expect(isPackagePurchasable({ amount: 7900 })).toBe(true);
  });

  it('allows a zero price, because the guard is about absent prices not cheap ones', () => {
    // Zero is a real amount. Whether a ₦0 bouquet should exist is for the server's `purchasable` to say.
    expect(isPackagePurchasable({ purchasable: true, amount: 0 })).toBe(true);
    expect(isPackagePurchasable({ purchasable: false, amount: 0 })).toBe(false);
  });
});

describe('the reason shown to a customer', () => {
  it('has copy for every reason the server can send', () => {
    for (const reason of ALL_REASONS) {
      const label = packageUnavailableLabel(reason);
      expect(label, reason).toBeTruthy();
      expect(label.length, reason).toBeLessThan(60);
    }
  });

  it('falls back to something vague rather than alarming for an unknown code', () => {
    // An unrecognised code is our bug, not the customer's problem.
    expect(packageUnavailableLabel('SOMETHING_NEW')).toBe('Unavailable right now');
    expect(packageUnavailableLabel(null)).toBe('Unavailable right now');
    expect(packageUnavailableLabel(undefined)).toBe('Unavailable right now');
  });

  it('distinguishes the states a customer can act on', () => {
    // "try again" and "reopen" are actionable; the rest are not, and must not pretend to be.
    expect(packageUnavailableLabel('PRICE_UNAVAILABLE')).toMatch(/try again/i);
    expect(packageUnavailableLabel('PRICE_CHANGED')).toMatch(/reopen|new amount/i);
    expect(packageUnavailableLabel('PRODUCT_WITHDRAWN')).toMatch(/no longer/i);
    expect(packageUnavailableLabel('RETAIL_PRICE_UNSET')).toMatch(/not on sale/i);
  });

  it('collapses the configuration states into one customer-visible fact', () => {
    // Disabled, unmapped and price-unset are operator distinctions; separating them would reveal how the
    // catalogue is wired.
    const collapsed = ['PRODUCT_DISABLED', 'BILLER_DISABLED', 'NOT_MAPPED'].map(packageUnavailableLabel);
    expect(new Set(collapsed).size).toBe(1);
  });

  it('never names a vendor or an internal system', () => {
    const forbidden = /9psb|psb|flutterwave|flw|vtpass|swerv|suregifts|provider|biller|mapping|catalogue/i;
    for (const reason of [...ALL_REASONS, 'SOMETHING_NEW', null]) {
      expect(packageUnavailableLabel(reason as string), String(reason)).not.toMatch(forbidden);
    }
  });

  it('does not claim nothing was charged, because nothing was attempted', () => {
    // VEND_REFUSAL_MESSAGE ends with a reassurance meant for a refused attempt, which would confuse a
    // customer who is only browsing.
    for (const reason of ALL_REASONS) {
      expect(packageUnavailableLabel(reason), reason).not.toMatch(/charged/i);
    }
  });
});

describe('the cable screen actually renders it', () => {
  const screen = readFileSync(
    join(import.meta.dirname, '..', '..', 'app', 'cable.tsx'),
    'utf8',
  );

  it('lists every product, not only the buyable ones', () => {
    expect(screen).toMatch(/listingsFor\(provider\)/);
    expect(screen).toMatch(/listings\.map\(/);
  });

  it('disables an unavailable row rather than letting it be selected', () => {
    expect(screen).toMatch(/disabled=\{!buyable\}/);
    expect(screen).toMatch(/if \(!buyable \|\| p\.amount === null\) return;/);
  });

  it('shows the reason in place of a price', () => {
    expect(screen).toMatch(/packageUnavailableLabel\(p\.unavailableReason\)/);
    expect(screen).toMatch(/cable-unavailable-\$\{p\.planName\}/);
  });

  it('tells assistive technology why the row cannot be used', () => {
    expect(screen).toMatch(/accessibilityState=\{\{ selected: active, disabled: !buyable \}\}/);
    expect(screen).toMatch(/accessibilityHint=\{buyable \? undefined :/);
  });

  it('does not fall back to the empty state when only unavailable packages exist', () => {
    // Must not show "No packages available" while withholding the list and the reason.
    expect(screen).toMatch(/listings\.length === 0 \?/);
    expect(screen).not.toMatch(/packages\.length === 0 \?/);
  });
});
