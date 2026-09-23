/**
 * PulseGifts client rules.
 *
 * The screens cannot be imported here — React Native's Flow-typed source breaks the test transform —
 * so everything worth asserting lives in `lib/voucherLogic.ts` and is tested directly. Where a claim is
 * about the SCREEN, it is asserted by reading the file, which is the convention `routes.test.ts` and
 * `freshScreenState.test.ts` already use.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  amountOptionsFor,
  canRevealVoucher,
  describeIdempotencyConflict,
  describeVoucherPurchase,
  filterVoucherProducts,
  groupVoucherCode,
  shouldShowBalance,
  validateVoucherAmount,
  voucherStatusLabel,
} from '../voucherLogic';

const read = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');

const FIXED = { code: 'A', name: 'Fixed', denominations: [1000, 2000, 5000] };
const RANGED = { code: 'B', name: 'Ranged', minValue: 1000, maxValue: 50_000 };
const OPEN = { code: 'C', name: 'Open' };

describe('the amount picker matches what the product will accept', () => {
  it('offers only the fixed denominations, and no keypad, for a fixed product', () => {
    /*
     * A keypad on a fixed-denomination card is a field whose every unusual value the provider rejects.
     * The refusal is clean, but the customer still watched a purchase fail for a reason nothing told
     * them about.
     */
    const p = amountOptionsFor(FIXED);
    expect(p.options).toEqual([1000, 2000, 5000]);
    expect(p.allowsCustomAmount).toBe(false);
  });

  it('keeps the keypad for a range product, because a chip cannot cover a range', () => {
    // A customer who wants ₦7,500 must not be pushed to ₦5,000 by the UI.
    const p = amountOptionsFor(RANGED);
    expect(p.allowsCustomAmount).toBe(true);
    expect(p.min).toBe(1000);
    expect(p.max).toBe(50_000);
  });

  it('never suggests an amount outside the range', () => {
    /*
     * The bug this prevents: a ₦500 chip on a card whose minimum is ₦1,000 is a button that always
     * fails. Suggestions are filtered by the range rather than clamped to it.
     */
    const p = amountOptionsFor({ ...RANGED, minValue: 5000, maxValue: 20_000 });
    for (const v of p.options) {
      expect(v).toBeGreaterThanOrEqual(5000);
      expect(v).toBeLessThanOrEqual(20_000);
    }
  });

  it('still offers something when the product declares no constraints at all', () => {
    // The server lets these through unverified and lets the provider decide; the client matches.
    const p = amountOptionsFor(OPEN);
    expect(p.options.length).toBeGreaterThan(0);
    expect(p.allowsCustomAmount).toBe(true);
  });

  it('drops junk denominations rather than rendering a broken chip', () => {
    const p = amountOptionsFor({ ...FIXED, denominations: [1000, 0, -5, Number.NaN, 2000] as number[] });
    expect(p.options).toEqual([1000, 2000]);
  });
});

describe('local amount validation is a courtesy, and errs towards allowing', () => {
  it('accepts an exact denomination and rejects an off one', () => {
    expect(validateVoucherAmount(FIXED, 2000).ok).toBe(true);
    expect(validateVoucherAmount(FIXED, 1500).ok).toBe(false);
  });

  it('accepts anything inside a range, including the bounds', () => {
    expect(validateVoucherAmount(RANGED, 1000).ok).toBe(true);
    expect(validateVoucherAmount(RANGED, 7500).ok).toBe(true);
    expect(validateVoucherAmount(RANGED, 50_000).ok).toBe(true);
  });

  it('says the actual limit rather than "invalid amount"', () => {
    // An error that states the bound lets the customer fix it in one attempt.
    expect(validateVoucherAmount(RANGED, 500).message).toContain('₦1,000');
    expect(validateVoucherAmount(RANGED, 99_999).message).toContain('₦50,000');
  });

  it('allows an unconstrained product through', () => {
    /*
     * Deliberately permissive: too strict silently blocks a sale the provider would have honoured, with
     * nothing logged because from our side nothing failed. Too permissive ends in an automatic refund.
     */
    expect(validateVoucherAmount(OPEN, 3333).ok).toBe(true);
  });

  it('rejects nothing-typed, zero and negative', () => {
    for (const bad of [null, 0, -100]) {
      expect(validateVoucherAmount(RANGED, bad as number | null).ok).toBe(false);
    }
  });
});

describe('the code is grouped for reading and copied bare', () => {
  it('groups in fours', () => {
    expect(groupVoucherCode('262256943944')).toBe('2622 5694 3944');
  });

  it('is stable when the code does not divide evenly', () => {
    expect(groupVoucherCode('12345')).toBe('1234 5');
  });

  it('handles an absent code without rendering "undefined"', () => {
    expect(groupVoucherCode(null)).toBe('');
    expect(groupVoucherCode(undefined)).toBe('');
  });

  it('the detail screen copies the ungrouped value', () => {
    /*
     * THE bug this guards: a code pasted into a merchant's checkout with spaces in it does not work,
     * and the customer has no way to know why. The grouped string is for the eye only.
     */
    const src = read('app/gift-card-detail.tsx');
    expect(src).toContain('value={groupVoucherCode(reveal.code)} copyValue={reveal.code}');
  });
});

describe('status copy answers the question the customer is actually asking', () => {
  it('calls a pending card "being prepared", not "processing" or "failed"', () => {
    const s = voucherStatusLabel('pending');
    expect(s.label).toBe('Being prepared');
    expect(s.tone).toBe('waiting');
  });

  it('distinguishes refunded from failed, because the money is in a different place', () => {
    // "on its way" vs "back in your wallet" is the only thing a customer checking their balance needs.
    expect(voucherStatusLabel('refunded').detail).toMatch(/back in your wallet/i);
    expect(voucherStatusLabel('failed').detail).toMatch(/on its way/i);
  });

  it('treats an unknown status as waiting rather than as an error', () => {
    /*
     * A status the client does not recognise must not be shown as a failure — the server owns this
     * vocabulary and may add to it, and "your gift card failed" for a state we simply do not know is a
     * lie in the alarming direction.
     */
    expect(voucherStatusLabel('something_new').tone).toBe('waiting');
    expect(voucherStatusLabel(null).tone).toBe('waiting');
  });

  it('allows a reveal only for an issued card', () => {
    expect(canRevealVoucher('issued')).toBe(true);
    for (const s of ['pending', 'failed', 'refunded', null, undefined, '']) {
      expect(canRevealVoucher(s as string | null | undefined)).toBe(false);
    }
  });
});

describe('the purchase outcome', () => {
  it('reads pending as pending, and offers no code to look at', () => {
    const d = describeVoucherPurchase({ status: 'pending', orderId: 1 });
    expect(d.outcome).toBe('pending');
    expect(d.canViewCode).toBe(false);
    expect(d.celebrate).toBe(false);
  });

  it('never presents a pending purchase as a failure', () => {
    // The money has gone and the card is coming. Calling that a failure invites a duplicate purchase.
    const d = describeVoucherPurchase({ status: 'pending' });
    expect(d.title).not.toMatch(/fail|error|problem/i);
    expect(d.message).not.toMatch(/fail|error/i);
  });

  it('distinguishes a refund that worked from one that did not', () => {
    /*
     * `refunded: false` is the only voucher outcome where the customer is genuinely out of pocket, so
     * it must not claim the money is already back.
     */
    expect(describeVoucherPurchase({ status: 'refunded', refunded: true }).message).toMatch(/nothing has been charged/i);
    const failed = describeVoucherPurchase({ status: 'refunded', refunded: false });
    expect(failed.message).toMatch(/team has been alerted|not lost/i);
  });

  it('prefers the server\'s message over its own copy', () => {
    // The receipt says what the server recorded, not what the client guessed.
    const d = describeVoucherPurchase({ status: 'issued', message: 'Server said this' });
    expect(d.message).toBe('Server said this');
  });

  it('treats an unrecognised status as pending, never as issued', () => {
    /*
     * Defaulting to `issued` would send a customer to a reveal screen for a code that does not exist.
     * Pending is the only safe default.
     */
    const d = describeVoucherPurchase({ status: 'weird' });
    expect(d.outcome).toBe('pending');
    expect(d.canViewCode).toBe(false);
  });

  it('survives a missing body', () => {
    expect(describeVoucherPurchase(null).outcome).toBe('pending');
  });
});

describe('a refused repeat is not an outcome of this purchase', () => {
  /*
   * A 409 from the purchase endpoint has two unrelated senses. Before this existed, the idempotency one
   * fell through to the generic pending copy — the right OUTCOME by accident, but the wrong thing to say,
   * because these are exactly the replies whose purpose is to stop somebody paying twice.
   */
  it('maps every code the middleware actually emits', () => {
    for (const code of ['REQUEST_IN_PROGRESS', 'PAYMENT_OUTCOME_UNCONFIRMED', 'DUPLICATE_TRANSACTION']) {
      const d = describeIdempotencyConflict(code);
      expect(d, `unmapped middleware code: ${code}`).not.toBeNull();
      expect(d!.message).not.toMatch(/try again/i);
    }
  });

  it('recognises PAYMENT_OUTCOME_UNCONFIRMED, which a substring guess would have missed', () => {
    /*
     * The first attempt matched on "INDETERMINATE". The middleware's code for that state is
     * `PAYMENT_OUTCOME_UNCONFIRMED`, so the case that matters most — an earlier attempt that died AFTER
     * the money moved — would have been told their card was simply on its way.
     */
    expect(describeIdempotencyConflict('PAYMENT_OUTCOME_UNCONFIRMED')?.title).toBe('We are confirming this');
  });

  it('returns null for anything else, so the body is read instead', () => {
    for (const code of ['WRONG_PIN', '', null, undefined, 'SOMETHING_NEW']) {
      expect(describeIdempotencyConflict(code as string | null | undefined)).toBeNull();
    }
  });

  /** Comments stripped: prose explaining a rule must not satisfy a test looking for its absence. */
  const buySource = () =>
    read('app/gift-card-buy.tsx')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  it('the buy screen checks for a conflict BEFORE treating a 409 as a refund', () => {
    // Both are 409; only one of them must not offer another attempt.
    const src = buySource();
    const conflict = src.indexOf('describeIdempotencyConflict');
    const refundBranch = src.indexOf('setResult(err.data');
    expect(conflict).toBeGreaterThan(-1);
    expect(refundBranch).toBeGreaterThan(-1);
    expect(conflict).toBeLessThan(refundBranch);
  });

  it('the conflict screen offers no retry', () => {
    /*
     * The purchase has already been accepted. The only correct destination is the list where it will
     * appear — offering another attempt is how a customer creates the second charge this reply exists to
     * prevent.
     */
    const src = buySource();
    const block = src.slice(src.indexOf('if (conflictNotice)'), src.indexOf('if (result)'));
    expect(block).toContain('See my gift cards');
    expect(block).not.toMatch(/try again|Retry|Try Again/i);
  });
});

describe('the balance is only shown when it means something', () => {
  it('shows it once it differs from the face value', () => {
    // A gift card is not spend-once: what is left is a different number from what it was worth.
    expect(shouldShowBalance({ id: 1, faceValue: '5000.00', balance: '2500.00' })).toBe(true);
  });

  it('hides it on an untouched card', () => {
    expect(shouldShowBalance({ id: 1, faceValue: '5000.00', balance: '5000.00' })).toBe(false);
  });

  it('hides it when the provider has never told us one', () => {
    expect(shouldShowBalance({ id: 1, faceValue: '5000.00', balance: null })).toBe(false);
  });

  it('shows a zero balance, because a fully spent card is worth saying', () => {
    expect(shouldShowBalance({ id: 1, faceValue: '5000.00', balance: '0.00' })).toBe(true);
  });
});

describe('search covers what a customer would actually type', () => {
  const products = [
    { code: 'A', name: 'Shoprite', categories: ['Groceries'], stores: ['Shoprite Ikeja'] },
    { code: 'B', name: 'Jumia', categories: ['Online'] },
  ];

  it('matches the name, the category and the store', () => {
    expect(filterVoucherProducts(products, 'shop')).toHaveLength(1);
    expect(filterVoucherProducts(products, 'groceries')).toHaveLength(1);
    expect(filterVoucherProducts(products, 'ikeja')).toHaveLength(1);
  });

  it('returns everything for an empty query', () => {
    expect(filterVoucherProducts(products, '   ')).toHaveLength(2);
  });
});

describe('the unavailable state is not a dead end', () => {
  /*
   * Both of these shipped wrong and were caught by looking at a real phone rather than by a test — the
   * screen was a single grey card on an otherwise empty black screen, under a heading offering a choice
   * that was not available. Pinned here now.
   */
  const hub = read('app/gift-cards.tsx');

  it('offers a control that actually retries', () => {
    // "Please try again in a few minutes" with nothing to press describes work the customer must do by hand.
    expect(hub).toContain('catalogueQ.refetch()');
    expect(hub).toContain("title=\"Try again\"");
  });

  it('suppresses the "Choose a gift card" heading when there is nothing to choose', () => {
    expect(hub).toMatch(/\{!disabled && \(\s*<Text style=\{\[styles\.sectionLabel/);
  });

  it('says what the product is rather than leaving the screen blank', () => {
    const block = hub.slice(hub.indexOf('{disabled && active.length === 0 && ('));
    expect(block).toContain('PULSEGIFTS_NAME');
    expect(block).toMatch(/PulsePay wallet/);
  });

  it('still says nothing was charged, and still names no provider', () => {
    const block = hub.slice(
      hub.indexOf('{disabled && active.length === 0 && ('),
      hub.indexOf('products.length === 0'),
    );
    expect(block).toMatch(/Nothing has been charged/);
    expect(block).not.toMatch(/sure\s*gifts?/i);
  });

  it('centres the empty state as a direct child of the scroll content', () => {
    /*
     * `flex: 1` + `justifyContent: 'center'` only centres when the view is a direct flex child of the
     * scroll content. The first version nested it inside a section, so it sat in the top third with a
     * large dead gap beneath the button — which reads as a page that failed to finish loading rather than
     * a state somebody designed.
     */
    expect(hub).toMatch(/empty: \{ flex: 1, alignItems: 'center', justifyContent: 'center'/);
  });

  it('does not take the whole screen over when the customer already owns cards', () => {
    /*
     * Their cards are why they opened the screen and those still work. A full-screen takeover would push
     * somebody's own property out of view to announce that BUYING is off.
     */
    expect(hub).toContain('disabled && active.length === 0');
    expect(hub).toContain('disabled && active.length > 0');
    const compact = hub.slice(hub.indexOf('{disabled && active.length > 0 && ('));
    expect(compact).toContain('Buying is unavailable right now');
    expect(compact).toMatch(/codes still work/);
  });
});

describe('the screens keep the rules the server relies on', () => {
  const buy = read('app/gift-card-buy.tsx');
  const detail = read('app/gift-card-detail.tsx');
  const hub = read('app/gift-cards.tsx');

  it('mints ONE idempotency key per purchase screen instance', () => {
    /*
     * A key regenerated per attempt turns a retry after a timeout into a second purchase — and for a
     * gift card that is paying twice for one code.
     */
    expect(buy).toContain('useState(() => newIdempotencyKey())');
    expect(buy.match(/newIdempotencyKey\(\)/g) ?? []).toHaveLength(1);
  });

  it('sends the purchase with the bill timeout, not the default', () => {
    // A provider round trip for a voucher can outlast the default budget; a client timeout is an
    // INDETERMINATE outcome, which is the expensive kind.
    expect(buy).toContain('BILL_REQUEST_TIMEOUT_MS');
  });

  it('uses the voucher scopes rather than reusing transfer', () => {
    expect(buy).toContain('biometricScope="voucher_purchase"');
    expect(detail).toContain('biometricScope="voucher_reveal"');
  });

  it('treats a 409 as an outcome to display, not an error to throw', () => {
    // 409 is the documented "we refunded you" reply. Showing a generic error for it would hide the
    // one fact the customer needs.
    expect(buy).toContain('err?.status === 409');
  });

  it('discards the revealed code when hiding, so re-showing re-authorises', () => {
    /*
     * `freshScreenState.test.ts` records holding a decrypted PAN in component state as a bug class.
     * The same applies to a voucher code.
     */
    expect(detail).toContain('setReveal(null)');
  });

  it('does not keep the revealed code in a query cache', () => {
    // The query cache is persisted to disk. A bearer code must live in component state only.
    expect(detail).not.toMatch(/queryKey:\s*\[['"]voucher-reveal/);
    expect(detail).not.toMatch(/useQuery[\s\S]{0,200}reveal\(/);
  });

  it('never names the provider anywhere in the three screens', () => {
    for (const [name, src] of [['hub', hub], ['buy', buy], ['detail', detail]] as const) {
      expect(src, `${name} screen names the provider`).not.toMatch(/sure\s*gifts?/i);
    }
  });

  it('accounts for the bottom edge on every new screen', () => {
    // screenEdgeInsets.test.ts walks the directory; this states the intent alongside the rest.
    for (const src of [hub, buy, detail]) expect(src).toContain('bottomPad');
  });
});
