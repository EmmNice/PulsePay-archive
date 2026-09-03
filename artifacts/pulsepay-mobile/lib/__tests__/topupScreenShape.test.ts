/**
 * The airtime and data screens ask for the number first.
 *
 * Reported alongside the support screen: "the data section, how it look clean".
 *
 * The arrangement was backwards. Five network buttons were the first and largest thing on both
 * screens — asking a question the app answers itself from the number a moment later, and then
 * answers again authoritatively from the provider, which silently replaced whatever the customer
 * had chosen. So the most prominent control was the one that mattered least, and the customer's
 * own tap on it was overridden without a word.
 *
 * Everything else on these screens follows from the number: the network is detected from it and
 * the plans are priced for it. So it goes first.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const codeOnly = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const DATA = codeOnly(read('app/data-plans.tsx'));
const AIRTIME = codeOnly(read('app/airtime.tsx'));

describe.each([
  ['data', DATA, 'data'],
  ['airtime', AIRTIME, 'airtime'],
])('%s screen', (_name, SRC, prefix) => {
  it('puts the phone number above the network', () => {
    const phone = SRC.indexOf('label="Phone number"');
    const network = SRC.indexOf('>Network<');
    expect(phone).toBeGreaterThan(-1);
    expect(network).toBeGreaterThan(-1);
    expect(phone).toBeLessThan(network);
  });

  it('offers the customer their own number in one tap', () => {
    expect(SRC).toContain(`testID="${prefix}-my-number"`);
    expect(SRC).toContain('myPhone.length === 11');
  });

  it('offers recently used numbers', () => {
    /*
     * Typing eleven digits is the slowest part of these screens, and a mistyped digit sends the
     * top-up to a stranger's phone unrecoverably.
     */
    expect(SRC).toContain('recentRecipients(');
    expect(SRC).toContain(`testID={\`${prefix}-recent-`);
  });

  it('excludes the customer\'s own number from the recent list', () => {
    // It is offered separately, and showing it twice wastes a slot a real contact would use.
    expect(SRC).toContain('exclude: myPhone');
  });

  it('formats a recent number in groups, so a wrong digit is findable', () => {
    expect(SRC).toContain('formatNgPhone(r.phone)');
  });

  it('still detects the network from the number as it is typed', () => {
    // The reorder must not have removed the detection; it only stopped ASKING first.
    expect(SRC).toContain('detectNetwork(');
  });
});

describe('the data screen states the network rather than asking for it', () => {
  it('shows the detected network as a row with a way to correct it', () => {
    expect(DATA).toContain('testID="data-detected-network"');
    expect(DATA).toContain('setShowNetworkPicker(true)');
  });

  it('distinguishes a provider-confirmed network from a prefix guess', () => {
    /*
     * `providerNetwork` is the telco's own answer and the only thing that is right about a
     * ported line. Saying "Confirmed on this line" only when it has actually arrived is the
     * difference between a statement and a guess presented as one.
     */
    expect(DATA).toContain('Confirmed on this line');
    expect(DATA).toContain('Detected from the number');
    expect(DATA).toContain("providerNetwork ? 'Confirmed on this line' : 'Detected from the number'");
  });

  it('still shows the picker when nothing has been detected', () => {
    // An unrecognised prefix is real — a new allocation, or a landline typed by mistake.
    expect(DATA).toContain('{(!network || showNetworkPicker) && (');
  });

  it('keeps the provider override, which is what is right about a ported number', () => {
    expect(DATA).toContain('providerNetwork && providerNetwork !== network');
  });
});

describe('the amount is on the button', () => {
  it('names the price on the commit action', () => {
    /*
     * There was a summary strip repeating the size, validity and price of the plan already
     * highlighted a few rows above, and then a button reading "Buy Data" — so the one moment the
     * customer commits money was the one place the amount was not written.
     */
    expect(DATA).toContain('`Pay ₦${chosenPlan.price.toLocaleString()}`');
  });

  it('does not also render the old duplicate summary strip', () => {
    expect(DATA).not.toContain('styles.summaryAmount');
    expect(DATA).not.toContain('styles.summaryText');
  });

  it('still says what is being bought, under the button', () => {
    // Removing the duplicate must not remove the confirmation entirely.
    expect(DATA).toContain('styles.ctaCaption');
    expect(DATA).toContain('chosenPlan.size');
  });
});

describe('what the reorder must not have broken', () => {
  it('the data screen still prices from the provider catalogue, not the client', () => {
    /*
     * Sending a client-computed amount was the original pricing hole.
     *
     * The endpoint match tolerates a generic type parameter — `api.post<T>(...)` —
     * because the property being guarded is "this endpoint is called and no amount
     * is attached", not how the call site is typed. Pinning the literal text made
     * this fail when the response started being read for `providerStatus`.
     */
    expect(DATA).toMatch(/api\.post(<[^>]*>)?\('\/api\/data\/topup'/);
    expect(DATA).not.toMatch(/amount:\s*chosenPlan/);
  });

  it('every bill screen reports the provider verdict rather than assuming success', () => {
    /*
     * The bug this pins: all four screens called `setSuccess(true)` on any 2xx and
     * ignored the `providerStatus` the server had always been sending, so a vend
     * that was merely ACCEPTED — or one later refunded by the reconciler — rendered
     * a green "Successful".
     */
    for (const SRC of [DATA, AIRTIME]) {
      expect(SRC).toContain('describePurchaseOutcome(');
      expect(SRC).toContain('PurchaseResult');
      // The unconditional claim must not come back.
      expect(SRC).not.toMatch(/setSuccess\(true\)\s*;/);
    }
  });

  it('fires the success haptic only behind the celebrate guard', () => {
    /*
     * A success buzz is itself a claim — feeling the confirmation pattern for a
     * purchase nobody has confirmed teaches the customer to trust it, which makes
     * the next real failure worse.
     *
     * The haptic is not removed, it is GUARDED, so the assertion is about ordering:
     * `shouldCelebrate(` must appear before the success haptic, and immediately
     * before it rather than somewhere else in the file.
     */
    for (const SRC of [DATA, AIRTIME]) {
      const guard = SRC.indexOf('shouldCelebrate(');
      const haptic = SRC.search(/Haptics\.notificationAsync\([^)]*Success\)/);
      expect(guard).toBeGreaterThan(-1);
      expect(haptic).toBeGreaterThan(guard);
      // Within a few lines — i.e. the guard really wraps it.
      expect(haptic - guard).toBeLessThan(120);
    }
  });

  it('both screens still step up for a PIN before spending', () => {
    /*
     * The PROPERTY is "a PIN is required before money moves", not "a particular
     * component renders it". Airtime now authorises inside the checkout sheet —
     * `CheckoutSheet` switches to PIN mode and fires on the fourth digit — so it no
     * longer pushes a `PinStepUp` route. Data still uses the full-screen step.
     *
     * Asserted per screen against whichever gate it uses, so neither can lose its PIN
     * step without failing here.
     */
    expect(DATA).toContain('PinStepUp');
    expect(DATA).toContain("setStep('pin')");

    expect(AIRTIME).toContain('CheckoutSheet');
    expect(AIRTIME).toContain('onAuthorize');
    // The purchase is only ever called with a PIN (or a biometric grant) in hand.
    expect(AIRTIME).toMatch(/onAuthorize=\{\(pin\) => void submitPurchase\(pin\)\}/);
  });

  it('both screens still handle a debit with no answer', () => {
    // Three outcomes, not two: succeeded, failed, unknown.
    for (const SRC of [DATA, AIRTIME]) {
      expect(SRC).toContain('isTransportFailure(');
      expect(SRC).toContain('UnconfirmedDebit');
    }
  });

  it('the data screen still refuses to show plans it cannot honour', () => {
    // Falling back to a stale hardcoded list is how a customer is debited for a bundle that
    // never arrives.
    expect(DATA).toContain('Data plans unavailable');
    expect(DATA).toContain("catalogueQ.data?.available");
  });

  it('the data screen still groups plans by duration', () => {
    expect(DATA).toContain('How long do you need?');
    expect(DATA).toContain('buckets.map(');
  });
});
