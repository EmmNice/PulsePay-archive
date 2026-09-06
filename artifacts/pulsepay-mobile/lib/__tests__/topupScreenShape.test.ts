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
/* The shared bar both screens now delegate to. */
const BAR = codeOnly(read('components/PhoneBillerBar.tsx'));

describe.each([
  ['data', DATA, 'data'],
  ['airtime', AIRTIME, 'airtime'],
])('%s screen', (_name, SRC, prefix) => {
  it('asks for the number and the network in ONE bar, number-led', () => {
    /*
     * The reorder this file was written for is now structural: `PhoneBillerBar` holds the
     * biller mark on the left and the number in the middle, so the network cannot be
     * asked BEFORE the number — they are the same control. What replaced three stacked
     * blocks (phone field, recents grid, four-tile network row) is asserted here so the
     * screens cannot drift back to a row of tiles above the input.
     */
    expect(SRC).toContain('<PhoneBillerBar');
    expect(SRC).toContain('label="Phone number"');
    // The old four-tile network row must not come back.
    expect(SRC).not.toContain('styles.networkRow');
  });

  it('offers the customer their own number, and their recent ones', () => {
    /*
     * Typing eleven digits is the slowest part of these screens, and a mistyped digit
     * sends the top-up to a stranger's phone unrecoverably. These moved from a wrapped
     * grid of pills into the bar's own recents list — still one tap, no longer a block
     * that pushed the prices off screen.
     */
    expect(SRC).toContain('myPhone.length === 11');
    expect(SRC).toContain('recentRecipients(');
    expect(SRC).toMatch(/recents=\{\[/);
  });

  it("excludes the customer's own number from the recent list", () => {
    // It is offered first in the same list; showing it twice wastes a slot.
    expect(SRC).toContain('exclude: myPhone');
  });

  it('formats a recent number in groups, so a wrong digit is findable', () => {
    // Now done inside PhoneBillerBar, for every screen that uses it.
    expect(BAR).toContain('formatNgPhone(');
  });

  it('still detects the network from the number as it is typed', () => {
    // The bar states the network; detection is still what fills it in.
    expect(SRC).toContain('detectNetwork(');
  });

  it('lets the customer override a wrongly detected network', () => {
    /*
     * The property that matters for a PORTED line: detection is a prefix guess, and the
     * customer must be able to correct it. The four tiles are gone, so the override is
     * the biller mark plus the bar's own sheet.
     */
    expect(SRC).toContain('onSelectBiller');
    expect(SRC).toContain('billerOptions');
    expect(BAR).toContain('testID="phonebar-biller"');
    expect(BAR).toContain('phonebar-biller-sheet');
  });

  it('says where the network came from, rather than presenting a guess as fact', () => {
    // `detected` drives the "detected from the number" line under the bar.
    expect(SRC).toMatch(/detected=\{/);
    expect(BAR).toContain('detected from the number');
  });
});

describe('the data screen shows plans without asking to be told twice', () => {
  it('drops the "enter a number to see plans" placeholder', () => {
    /*
     * It occupied exactly the space the plans fill a moment later, so the screen rendered
     * a box explaining that it was empty. The plans populate on their own once the number
     * is valid.
     */
    expect(DATA).not.toContain('Enter the full phone number to see the plans');
  });

  it('keeps the provider override, which is what is right about a ported number', () => {
    expect(DATA).toContain('providerNetwork');
  });
});

describe('the amount is on the button', () => {
  it('names the price on the commit action', () => {
    /*
     * There was a summary strip repeating the size, validity and price of the plan already
     * highlighted a few rows above, and then a button reading "Buy Data" — so the one moment the
     * customer commits money was the one place the amount was not written.
     */
    expect(DATA).toContain('`Pay ₦${(chosenPlan.payable ?? chosenPlan.price).toLocaleString()}');
  });

  it('pins the commit action in a sticky bar, not the tail of the scroll list', () => {
    /*
     * The reported "selecting a plan does nothing" bug: the button was the final child of
     * the ScrollView, so with a full bucket of plans above it (MTN monthly is ~30 tiles) it
     * sat a screen or two below the fold. Choosing a plan revealed a CTA the customer never
     * scrolled to. It now lives in a bar outside the scroll area, mounted only once a plan
     * is chosen — guard both facts so it cannot regress back into the list.
     */
    expect(DATA).toContain('styles.ctaBar');
    // The bar sits after the ScrollView closes, not inside it.
    expect(DATA.indexOf('styles.ctaBar')).toBeGreaterThan(DATA.indexOf('</ScrollView>'));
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

    /*
     * Scoped to the TOPUP CALL'S OWN ARGUMENTS, not the whole file.
     *
     * This used to be `expect(DATA).not.toMatch(/amount:\s*chosenPlan/)` — a substring ban
     * standing in for the property. It broke the moment the screen gained an auto-renew
     * toggle, which builds a SUBSCRIPTION payload that legitimately carries
     * `amount: chosenPlan.price`: a subscription row stores the figure it will debit, so
     * omitting it is not an option there.
     *
     * The property being protected was only ever about `/api/data/topup` — the server prices
     * that from the provider's live catalogue for the number, and accepting a client figure
     * was the original pricing hole. So the assertion now reads the call's argument object and
     * nothing else, which is both stricter about the endpoint and blind to unrelated code.
     */
    const callAt = DATA.search(/api\.post(<[^>]*>)?\('\/api\/data\/topup'/);
    expect(callAt).toBeGreaterThan(-1);
    // From the endpoint to the end of the argument object.
    const args = DATA.slice(callAt, DATA.indexOf('});', callAt) + 3);
    expect(args, 'the data topup call must not send a client-computed amount').not.toMatch(
      /\bamount\b\s*:/,
    );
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
    for (const SRC of [DATA, AIRTIME]) {
      expect(SRC).toContain('CheckoutSheet');
      // The purchase is only ever called with a PIN or a biometric grant in hand.
      expect(SRC).toMatch(/onAuthorize=\{\(pin\) => void submitPurchase\(pin\)\}/);
      expect(SRC).toMatch(/onBiometricAuthorized=/);
    }
  });

  it('both screens still handle a debit with no answer', () => {
    // Three outcomes, not two: succeeded, failed, unknown.
    for (const SRC of [DATA, AIRTIME]) {
      /*
       * `isIndeterminateOutcome`, not `isTransportFailure`. The narrower predicate only catches a
       * request that got no HTTP response at all, and missed a 502 from a gateway rather than from
       * our API — which is the same unknown state and was being rendered as `Request failed (502)`.
       */
      expect(SRC).toContain('isIndeterminateOutcome(');
      expect(SRC).not.toContain('isTransportFailure(');
      expect(SRC).toContain('UnconfirmedDebit');
    }
  });

  it('the data screen still refuses to show plans it cannot honour', () => {
    // Falling back to a stale hardcoded list is how a customer is debited for a bundle that
    // never arrives.
    expect(DATA).toContain('Data plans unavailable');
    expect(DATA).toContain("catalogueQ.data?.available");
  });

  it('the data screen still groups plans by duration — now as a filter inside the sheet', () => {
    /*
     * The duration groups moved from chips on the FORM to a filter inside the bundle sheet, so
     * choosing a length is no longer a step you must complete before any price is visible (and
     * "All" became possible, which the old one-bucket-at-a-time screen could not offer).
     * The server still owns the grouping; only where it is rendered changed.
     */
    const sheet = read('components/DataBundleSheet.tsx');
    expect(DATA).toContain('buckets={buckets}');
    expect(sheet).toContain('buckets');
    expect(sheet).toMatch(/label:\s*'All'/);
    expect(sheet).toMatch(/p\.bucket === filter/);
  });
});
