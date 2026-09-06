/**
 * Every amount field in the app goes through one component.
 *
 * ## What this is protecting
 *
 * `lib/amountInput.ts` held a careful, tested formatter for a long time and exactly ONE
 * screen used it. Every other screen hand-rolled its own field with a one-line regex, so the
 * app displayed the same figure several different ways — Buy Airtime showed a raw `20000`
 * while the auto-renew card directly beneath it read "₦20,000.00".
 *
 * Grouping is not decoration on a money field. `20000` and `200000` differ by one character
 * in the middle of a run of zeros, which is exactly where the eye does not count.
 *
 * `components/CurrencyInput.tsx` is now that one field, and these assertions are what stop
 * the next amount screen from starting a ninth copy. They are source-level because the
 * property is "which component the screen reaches for", which no rendered frame reveals.
 *
 * ## The two sanctioned exceptions, and why
 *
 * `add-money` and `send-external` still render a bare `TextInput`, deliberately: both compose
 * the field INTO a larger amount block — a ₦ prefix, a hairline rule and preset pills laid
 * out around it — and `CurrencyInput` brings its own frame. What matters is that they use the
 * shared FORMATTER, and the assertions below hold them to exactly that rather than letting
 * "it's composed differently" become a licence to re-hand-roll the parsing too.
 */
import fs from 'fs';
import path from 'path';

import { describe, it, expect } from 'vitest';

import { parseAmountInput, sanitiseAmountInput } from '../amountInput';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * The file with its comments removed, for any assertion about what the code does NOT contain.
 *
 * Load-bearing, and this test caught itself needing it: several of these screens now explain
 * the regex they used to use in prose, so a `not.toContain` over the raw text fails on the
 * explanation of the fix rather than on the defect. The inverse is worse — an assertion that
 * passes because it matched a docblock has stopped covering the code without failing.
 */
const codeOf = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

/**
 * Screens that must use the shared component outright.
 *
 * `app/subscriptions.tsx` was here and is not any more, because it no longer has an amount field.
 * Its create form asked for a free-text name and an amount and posted no biller, so every
 * subscription it made was charged with `toWalletId: null` and vended nothing — a monthly debit
 * that bought nothing. Creation moved to the bill screens, which are on this list, so the amount is
 * still entered through the shared component; it is just entered somewhere that can spend it.
 */
const COMPONENT_SCREENS = [
  'app/airtime.tsx',
  'app/electricity.tsx',
  'app/send-internal.tsx',
  'app/card-detail.tsx',
  'app/vault-create.tsx',
  'app/vault-detail.tsx',
  'app/qr/request.tsx',
];

/**
 * Screens that must NOT grow an amount field back.
 *
 * The subscriptions screen is the one case where an amount input would be a defect rather than a
 * missing feature: an amount typed there has no biller attached to it, which is the whole bug.
 */
const NO_AMOUNT_SCREENS = ['app/subscriptions.tsx'];

/** Screens that compose the field themselves but must still use the shared formatter. */
const FORMATTER_SCREENS = ['app/add-money.tsx', 'app/send-external.tsx'];

describe('the subscriptions screen has no amount field to get wrong', () => {
  it.each(NO_AMOUNT_SCREENS)('%s collects no amount', (rel) => {
    /*
     * Not a style rule. An amount on this screen is money with no destination — the create form
     * that used to be here produced subscriptions the biller charged and could not deliver. If an
     * amount field reappears, so has the bug.
     */
    const code = codeOf(rel);
    expect(code).not.toContain('<CurrencyInput');
    expect(code).not.toMatch(/buildCreatePayload/);
  });
});

describe('every amount screen uses the shared component', () => {
  it.each(COMPONENT_SCREENS)('%s renders CurrencyInput', (rel) => {
    const src = read(rel);
    expect(src).toContain("from '@/components/CurrencyInput'");
    expect(src).toContain('<CurrencyInput');
  });

  it.each([...COMPONENT_SCREENS, ...FORMATTER_SCREENS])(
    '%s does not hand-roll a sanitiser',
    (rel) => {
      /*
       * The two regexes that were copied from screen to screen. `[^0-9]` silently destroyed a
       * pasted "₦20,000.00" by stripping the decimal point — multiplying the amount by 100 —
       * and `[^0-9.]` kept EVERY dot, so "1.2.3" survived the field and `parseFloat` quietly
       * read it as 1.2.
       *
       * See `codeOf` for why the comments come off first.
       */
      const code = codeOf(rel);

      expect(code).not.toContain('[^0-9]');
      expect(code).not.toContain('[^0-9.]');
    },
  );

  it.each(FORMATTER_SCREENS)('%s still uses the shared formatter', (rel) => {
    const src = read(rel);
    // Composing its own frame is allowed; re-implementing the parsing is not.
    expect(src).toContain('sanitiseAmountInput(');
    expect(src).toContain('groupAmountInput(');
  });

  it('no screen parses an amount with a bare comma strip any more', () => {
    /*
     * `qr/request.tsx` had `Number(amount.replace(/,/g, ''))` over a field with NO sanitiser
     * at all — `onChangeText={setAmount}`. Anything `Number` could not parse became NaN,
     * which disabled the button with nothing on screen saying why. A merchant typing
     * "₦4,500" — the form the app prints everywhere else — got a dead button.
     *
     * That field is the worst one in the app to leave unguarded: 9PSB bakes the figure into
     * the QR payload and the payer cannot change it, so a wrong digit ships a code demanding
     * the wrong money that can only be cancelled and re-issued.
     */
    for (const rel of [...COMPONENT_SCREENS, ...FORMATTER_SCREENS]) {
      expect(codeOf(rel)).not.toMatch(/Number\(\s*\w+\.replace\(\/,\/g/);
    }
  });
});

describe('the component owns the whole field, so callers cannot diverge', () => {
  const component = read('components/CurrencyInput.tsx');

  it('displays the grouped string while storing the clean one', () => {
    expect(component).toContain('value={groupAmountInput(value)}');
    expect(component).toContain('const clean = sanitiseAmountInput(raw)');
  });

  it('uses decimal-pad rather than numeric', () => {
    /*
     * `numeric` offers a minus sign and a comma on some Android keyboards, and a customer
     * typing their own separator into a field that adds them produces "2,,000".
     */
    expect(component).toContain("keyboardType=\"decimal-pad\"");
    expect(component).not.toContain('keyboardType="numeric"');
  });

  it('announces the spelled-out amount as the accessible value', () => {
    // So a screen-reader user gets the same protection against a misread digit that the
    // preview line gives a sighted one, instead of hearing "two zero zero zero zero".
    expect(component).toContain('accessibilityValue={words');
  });
});

describe('a non-naira field never claims naira', () => {
  const component = read('components/CurrencyInput.tsx');

  it('suppresses the words preview outside NGN', () => {
    /*
     * `amountToWords` spells naira and kobo into the sentence it builds, so a dollar amount
     * would render "Twenty thousand naira" under a field the customer is typing dollars into
     * — a confident wrong answer about which currency is leaving, which is worse than no
     * preview at all. This is why the rollout had stalled on the two USD screens.
     */
    expect(component).toContain("showWords && currency === 'NGN'");
  });

  it('prefixes the right symbol', () => {
    expect(component).toContain("currency === 'USD' ? '$' : '₦'");
  });

  it('card-detail passes the card currency through rather than assuming naira', () => {
    const src = read('app/card-detail.tsx');
    // Withdrawing from a USD card is denominated in dollars; the limit field always is.
    expect(src).toContain("currency={isUsd ? 'USD' : 'NGN'}");
    expect(src).toContain('currency="USD"');
  });

  it('the naira screens do not pass a currency they do not need', () => {
    // Defaulting to NGN is what keeps eight screens from having to state it.
    for (const rel of ['app/vault-create.tsx', 'app/vault-detail.tsx', 'app/qr/request.tsx']) {
      expect(codeOf(rel)).not.toContain('currency=');
    }
  });
});

describe('the sanitiser behaviour the screens now inherit', () => {
  it('accepts the formatted form the app itself prints', () => {
    // The exact input that produced a dead button on the QR request screen.
    expect(parseAmountInput(sanitiseAmountInput('₦4,500'))).toBe(4500);
  });

  it('refuses a second decimal point instead of silently truncating', () => {
    // `[^0-9.]` let "1.2.3" through and `parseFloat` read it as 1.2.
    expect(sanitiseAmountInput('1.2.3')).toBe('1.23');
  });

  it('returns null rather than 0 for an empty field', () => {
    // So a caller testing `if (!amount)` cannot confuse ₦0 with nothing typed yet.
    expect(parseAmountInput('')).toBeNull();
  });
});
