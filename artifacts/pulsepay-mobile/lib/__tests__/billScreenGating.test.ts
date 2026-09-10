/**
 * Bill-screen verification gating, CTA placement, and in-sheet PIN entry.
 *
 * All three were reported from a real device and none is reachable by a unit test: one needs a
 * provider round-trip, one needs a phone with on-screen navigation buttons, one needs the system
 * keyboard. They are pinned at the source because each is a one-line regression and each costs
 * the customer either money or the ability to finish paying.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const BILLS_WITH_VERIFY = ['app/cable.tsx', 'app/electricity.tsx'] as const;

describe('the name lookup can gate the Pay button', () => {
  it('the verify bar reports its state, not just a name', () => {
    /*
     * A null name is FOUR situations — still typing, in flight, genuinely not found, or the
     * provider is unreachable — and only two are a reason to stop a payment. A screen given only
     * the name cannot tell them apart, which is why gating needed a separate signal.
     */
    const bar = code('components/CustomerVerifyBar.tsx');
    expect(bar).toMatch(/onStateChange\?: \(state: VerifyState\['kind'\]\) => void/);
  });

  it('every state transition is reported, via one setter', () => {
    /*
     * The Pay button is gated on this. A branch that updated the visible state and forgot to
     * report it would leave the customer on a disabled button with no way to work out why — so
     * there is exactly one setter and no direct `setState` calls remain.
     */
    const bar = code('components/CustomerVerifyBar.tsx');
    expect(bar).toMatch(/const applyState = \(next: VerifyState\) => \{/);
    expect(bar).toMatch(/onStateChange\?\.\(next\.kind\)/);
    expect(bar, 'a raw setState bypasses the reporting').not.toMatch(/setState\(\{ kind:/);
  });

  it.each(BILLS_WITH_VERIFY)('%s blocks Pay while checking and when not found', (file) => {
    const src = code(file);
    expect(src).toMatch(/onStateChange=\{setVerifyState\}/);
    expect(src).toMatch(
      /verificationBlocks = verifyState === 'checking' \|\| verifyState === 'not_found'/,
    );
    expect(src).toMatch(/disabled=\{verificationBlocks\}/);
  });

  it.each(BILLS_WITH_VERIFY)('%s does NOT block Pay when verification is merely unavailable', (file) => {
    /*
     * The most important assertion here. 9PSB's name enquiry is a third-party call that fails
     * independently of the vend, so a strict "verified or nothing" gate turns an outage on THEIR
     * side into a total outage of electricity and cable payments — bills people pay under time
     * pressure. `unavailable` and `unsupported` say nothing about the number and must never
     * refuse a payment.
     */
    const src = code(file);
    expect(src).not.toMatch(/verifyState !== 'found'/);
    expect(src).not.toMatch(/verificationBlocks[^\n]*'unavailable'/);
    expect(src).not.toMatch(/verificationBlocks[^\n]*'unsupported'/);
  });

  it.each(BILLS_WITH_VERIFY)('%s tells the customer WHY Pay is disabled', (file) => {
    // A disabled button with no explanation is indistinguishable from a broken one.
    expect(code(file)).toMatch(/verificationBlocks \?/);
    expect(code(file)).toMatch(/styles\.gateNote/);
  });
});

describe('the Pay CTA clears the system bars and floating overlays', () => {
  it.each(BILLS_WITH_VERIFY)('%s pins the CTA outside the scroll list', (file) => {
    /*
     * Two reported collisions: the button rendered under the on-screen navigation buttons, and
     * Samsung's pop-up-view "Close" pill sat on top of it. The pill is a system overlay we cannot
     * remove — the fix is to stop putting our only commit control in the strip the platform uses
     * for its own.
     */
    const src = code(file);
    expect(src).toMatch(/styles\.ctaBar/);
    expect(src.indexOf('styles.ctaBar')).toBeGreaterThan(src.indexOf('</ScrollView>'));
  });

  it.each(BILLS_WITH_VERIFY)('%s offsets by the real inset with extra overlay clearance', (file) => {
    expect(code(file)).toMatch(/Math\.max\(insets\.bottom, 12\) \+ 28/);
  });

  it.each(BILLS_WITH_VERIFY)('%s constrains the scroll list instead of padding it', (file) => {
    /*
     * This used to require `paddingBottom: 150` on `content`, as scroll room for the pinned bar.
     *
     * The bar does not need it. It renders AFTER the scroll container closes (asserted above),
     * is not absolutely positioned, and carries its own
     * `Math.max(insets.bottom, 12) + 28` — the +28 being clearance for Samsung's pop-up-view
     * "Close" pill, which is a real system overlay and is unaffected by anything here. As a flex
     * sibling the bar occupies its own space and covers no content.
     *
     * What made 150 look necessary was that the scroll container had no explicit flex, so
     * whether it stopped above the bar or grew past it depended on React Native's default
     * sizing. Nobody could state which, so the padding was reserved in case. Pinning the
     * container to `flex: 1` settles it, and the padding then became dead air at the end of the
     * form — which is what made these screens scroll with little on them.
     *
     * The invariant worth holding is the explicit sizing, not the magic number.
     */
    const src = code(file);
    expect(src).toMatch(
      /<(?:ScrollView|KeyboardAwareScrollViewCompat)\s+style=\{styles\.flex\}/,
    );
    expect(src).toMatch(/flex: \{ flex: 1 \}/);
    // The overlay clearance on the BAR is the thing that must survive, and does.
    expect(src).toMatch(/Math\.max\(insets\.bottom, 12\) \+ 28/);
  });
});

describe('an in-sheet PIN never uses the system keyboard', () => {
  it('PinSheet uses the drawn keypad, not PinPad', () => {
    /*
     * The reported bug: the sheet is anchored to the bottom of the window and the keyboard opens
     * over the bottom of the window, so the keyboard covered the dots, the title and the reason
     * for the request. `PinPad` raises the OS keyboard by design and is correct FULL-SCREEN; in a
     * sheet it cannot work.
     */
    const sheet = code('components/PinSheet.tsx');
    expect(sheet).toMatch(/PinKeypad/);
    expect(sheet, 'PinPad raises the OS keyboard over the sheet').not.toMatch(/<PinPad/);
  });

  it('the shared keypad exists and is self-contained', () => {
    const pad = code('components/PinKeypad.tsx');
    // Draws its own keys — no TextInput, therefore no keyboard.
    expect(pad).not.toMatch(/TextInput/);
    expect(pad).toMatch(/export function PinKeypad/);
    /*
     * And the indicator, so two callers cannot disagree about how a filled digit looks.
     *
     * This asserted `styles.dots` — four hollow 14px circles. `CheckoutSheet`, which is the
     * transfer and bill prompt, has always drawn 54×60 boxes with a dot inside, so the same four
     * digits looked different depending on the screen. Reported as the card PIN looking "static"
     * beside the normal transaction PIN, which it did. `PinKeypad` now draws the boxes.
     */
    expect(pad).toMatch(/styles\.boxes/);
    expect(pad).toMatch(/styles\.boxDot/);
  });

  it('the keypad fires only on the last digit, after the dot is drawn', () => {
    /*
     * Firing synchronously on the fourth press submits before the fourth dot paints, so the PIN
     * looks like it was accepted on three digits.
     */
    const pad = code('components/PinKeypad.tsx');
    expect(pad).toMatch(/next\.length === PIN_LENGTH/);
    expect(pad).toMatch(/setTimeout\(\(\) => onComplete\(next\), 110\)/);
  });

  it('the keypad goes inert while a PIN is being checked, without resizing the sheet', () => {
    // Unmounting it would collapse the sheet mid-request and shift everything under the thumb.
    const pad = code('components/PinKeypad.tsx');
    expect(pad).toMatch(/keypadDisabled/);
    expect(pad).toMatch(/opacity: 0\.45/);
    expect(pad).toMatch(/if \(disabled\) return;/);
  });

  it('PinSheet clears the digits when a PIN is rejected, and on open', () => {
    /*
     * ── THIS TEST WAS PINNING THE BUG ────────────────────────────────────────────
     *
     * It asserted `if (error) setPin('')`, which is precisely the broken form: it clears only when
     * the error STRING changes, and a wrong PIN is one constant sentence. So the SECOND consecutive
     * wrong PIN left four filled boxes in a keypad that refuses input at PIN_LENGTH — every press
     * inert, no way out but four presses of delete. `CheckoutSheet` and `PinStepUp` had both already
     * been fixed for exactly this; `PinSheet` kept it, and this assertion is part of why, because it
     * described the broken shape as the desired one.
     *
     * A test can hold a defect in place. The rule now lives once, in `usePinDigits`, keyed on the
     * attempt rather than the message — and `pinRejectionFeedback.test.ts` owns that property in
     * detail for every prompt.
     */
    const sheet = code('components/PinSheet.tsx');
    expect(sheet, 'PinSheet must not re-implement the clearing rule').not.toMatch(
      /if \(error\) setPin\(''\)/,
    );
    expect(sheet).toMatch(/usePinDigits\(\{ busy: loading, error \}\)/);
    // Opening still starts clean, and re-arms so a rejection just before dismissal is not swallowed.
    expect(sheet).toMatch(/if \(visible\) reset\(\)/);
  });
});

describe('cable packages read as a choice', () => {
  const cable = code('app/cable.tsx');

  it('marks the selected package strongly enough to see in light mode', () => {
    // 1px + 10% alpha was almost invisible on the warm light canvas.
    expect(cable).toMatch(/borderWidth: active \? 2 : 1/);
    expect(cable).toMatch(/\$\{colors\.primary\}1A/);
  });

  /*
   * ## What these two tests used to assert, and why it was wrong
   *
   * They required a "Save ₦X" pill per package, sourced from `useDiscountRules()` with
   * `kind: 'cable'`:
   *
   *     it('shows the instant discount per package, from the shared rules')
   *     it('renders no badge frame when a package has no rule')
   *
   * The reasoning given was that the pill and the checkout sheet read the same cache and
   * "cannot disagree about the saving". Internally consistent, and beside the point: the
   * saving did not exist. `POST /api/cable/pay` never consults the discount table. It
   * debits `amount + utility_convenience_fee`. So a ₦2,150 package with a ₦200 cable rule
   * displayed "₦2,150 · pay ₦1,950" with a green pill, posted `amount: "2150"`, and the
   * customer was charged ₦2,150 plus the fee. Nobody was ever charged ₦1,950.
   *
   * These tests were therefore holding a display bug in place — and holding it in the one
   * direction that makes a bank look like it is lying about a price. Replaced with the
   * behaviour that matches what the server does. See lib/__tests__/utilityFee.test.ts and
   * api-server/src/__tests__/utility-fee-pricing.test.ts.
   */
  it('shows one price per package: the total that will leave the wallet', () => {
    // A package list is a menu. The itemised breakdown belongs on the confirmation sheet,
    // where the customer is deciding rather than browsing.
    expect(cable).toMatch(/canQuoteTotal\(utilityFee\.fee\) \? charge\.total : p\.amount/);
    expect(cable).toMatch(/utilityCharge\(p\.amount, utilityFee\.fee\)/);
  });

  it('shows no discount badge, because cable has no discount', () => {
    expect(cable).not.toMatch(/styles\.packageBadge/);
    expect(cable).not.toMatch(/discountBadge\(/);
    expect(cable).not.toMatch(/quoteDiscount\(/);
  });

  it('reads the fee that is actually applied, not the rules that are not', () => {
    // Per biller now — DSTV can carry ₦200 while electricity carries nothing, so the hook
    // has to be told which biller it is asking about.
    expect(cable).toMatch(/useUtilityFee\('cable', provider\)/);
    expect(cable).not.toMatch(/useDiscountRules\(\)/);
  });
});
