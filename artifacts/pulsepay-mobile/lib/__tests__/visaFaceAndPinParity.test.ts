/**
 * Three changes from one round of owner review: the Visa card face, PIN parity between the
 * two transfer screens, and the PIN on card controls.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { describeControlChange } from '../cardControlsSummary';

const MOBILE = path.resolve(__dirname, '..', '..');

function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(MOBILE, ...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const CARD = code('components', 'CardItem.tsx');

/* ── 1. The Visa face ──────────────────────────────────────────────────────────── */

describe('a Visa card has its own face', () => {
  it('carries the specified midnight-to-cobalt values', () => {
    /*
     * The three from the brief: #0B132B, #1C2541, #0052FF. The ramp has five stops for the
     * same reason graphite and burgundy do — three stops band visibly across a card-sized
     * area — but the extra two sit BETWEEN the given values rather than replacing them.
     */
    const line = CARD.split('\n').find((l) => l.includes('const VISA_STOPS'));
    expect(line, 'VISA_STOPS is missing').toBeTruthy();
    for (const stop of ['#0B132B', '#1C2541', '#0052FF']) {
      expect(line, `VISA_STOPS lost ${stop}`).toContain(stop);
    }
  });

  it('holds the cobalt to the corner rather than across the face', () => {
    /*
     * #0052FF is saturated, and a card that is mostly that colour reads as plastic — the
     * opposite of what the other two faces achieve. The last stop arrives in the final 12%
     * of the diagonal, under the network mark.
     */
    const line = CARD.split('\n').find((l) => l.includes('const VISA_LOCATIONS'));
    expect(line).toBeTruthy();
    const stops = [...line!.matchAll(/[\d.]+/g)].map((m) => Number(m[0]));
    expect(stops[stops.length - 1]).toBe(1);
    expect(stops[stops.length - 2]!).toBeGreaterThanOrEqual(0.85);
  });

  it('is distinct from both existing faces', () => {
    /*
     * The collision this fixes: a Visa USD card and a Mastercard USD card were the SAME
     * burgundy, separable only by a 38px mark. Two cards in a carousel could look identical
     * while behaving differently at a terminal.
     */
    const stopsOf = (name: string) => {
      const line = CARD.split('\n').find((l) => l.includes(`const ${name} =`))!;
      return [...line.matchAll(/#[0-9A-Fa-f]{6}/g)].map((m) => m[0].toUpperCase());
    };
    const visa = stopsOf('VISA_STOPS');
    for (const other of ['GRAPHITE_STOPS', 'BURGUNDY_STOPS']) {
      const overlap = stopsOf(other).filter((s) => visa.includes(s));
      expect(overlap, `${other} shares stops with VISA_STOPS`).toEqual([]);
    }
  });

  it('takes a NETWORK, which is not a brand', () => {
    /*
     * The original rule in this file was "colourway from currency and status, nothing else",
     * written to stop a card taking its appearance from a merchant — a Netflix-red debit
     * card. That rule stands. A payment scheme is not a merchant: it is printed on the
     * plastic and the customer chose it when they created the card.
     *
     * The parameter name carries that distinction, and `cardVisualBoundaries.test.ts` still
     * forbids `merchant`, `brand` and `logo` in this signature.
     */
    const sig = CARD.match(/function getCardTheme\(([\s\S]*?)\) \{/)?.[1] ?? '';
    expect(sig).toMatch(/network/);
    expect(sig).not.toMatch(/merchant|brand|logo/i);
  });

  it('lets a dead or frozen card keep its state face', () => {
    /*
     * Order of the ternary, and it matters: "this card does not work" has to be the loudest
     * thing about it, louder than which scheme issued it.
     */
    const at = CARD.indexOf('stops: terminated');
    const chain = CARD.slice(at, CARD.indexOf('locations:', at));
    expect(chain.indexOf('TERMINATED_STOPS')).toBeLessThan(chain.indexOf('VISA_STOPS'));
    expect(chain.indexOf('FROZEN_STOPS')).toBeLessThan(chain.indexOf('VISA_STOPS'));
  });

  it('beats currency, so a Visa card is blue in either currency', () => {
    const at = CARD.indexOf('stops: terminated');
    const chain = CARD.slice(at, CARD.indexOf('locations:', at));
    expect(chain.indexOf('VISA_STOPS')).toBeLessThan(chain.indexOf('BURGUNDY_STOPS'));
  });

  it('gives the chip a silver plate, not gold', () => {
    /*
     * Gold on midnight blue is the one combination that reads as costume jewellery: close in
     * value, and the warm/cool clash is what cheap card artwork does.
     *
     * This pinned the literal expression `isVisa || isUsd ? 'silver' : 'gold'`, which was
     * currency-derived. It had to change when Mastercard and Verve got their own faces:
     * measuring production showed nobody holds a Visa card at all, so the two faces customers
     * actually see were both near-black and indistinguishable. Verve is now brushed steel —
     * the coolest face in the set — and the old rule would have given it GOLD, which is the
     * exact clash this test exists to prevent.
     *
     * So the assertion is now the property: the chip is silver on every cool face and gold
     * only on the warm one. That is what the rule always meant.
     */
    const chip = CARD.slice(CARD.indexOf('chipVariant:'));
    const expr = chip.slice(0, chip.indexOf('as '));
    expect(expr, 'gold must be reachable only via the warm (Mastercard) face').toMatch(
      /isMastercard[\s\S]*'gold'/,
    );
    expect(expr, 'Visa must not be able to take gold').not.toMatch(/isVisa[\s\S]{0,40}'gold'/);
    expect(expr, 'Verve must not be able to take gold').not.toMatch(/isVerve[\s\S]{0,40}'gold'/);
    expect(CARD).toContain('<EmvChip variant={theme.chipVariant} />');
  });

  it('every scheme customers actually hold has its own face', () => {
    /*
     * The correction that prompted this: giving Visa a blue face did not stop cards looking
     * alike, because a query against production found NO Visa cards at all — every live card
     * is Mastercard/USD or Verve/NGN. Those were burgundy `#3D0C15` and graphite `#08080A`:
     * two different colourways on paper, two dark rectangles in the hand.
     *
     * Two properties are asserted, and the second is the one the first attempt missed.
     */
    const stopsOf = (name: string) => {
      const line = CARD.split('\n').find((l) => l.includes(`const ${name} =`));
      expect(line, `${name} is missing`).toBeTruthy();
      return [...line!.matchAll(/#[0-9A-Fa-f]{6}/g)].map((m) => m[0].toUpperCase());
    };

    // 1. No two scheme faces share a single stop.
    // An array of pairs rather than an object, so the pairwise loop needs no string indexing.
    const faces: Array<readonly [string, string[]]> = [
      ['VISA_STOPS', stopsOf('VISA_STOPS')],
      ['MASTERCARD_STOPS', stopsOf('MASTERCARD_STOPS')],
      ['VERVE_STOPS', stopsOf('VERVE_STOPS')],
    ];
    for (let i = 0; i < faces.length; i += 1) {
      for (let j = i + 1; j < faces.length; j += 1) {
        const [aName, aStops] = faces[i]!;
        const [bName, bStops] = faces[j]!;
        const overlap = aStops.filter((s) => bStops.includes(s));
        expect(overlap, `${aName} and ${bName} share stops`).toEqual([]);
      }
    }

    /*
     * 2. They separate in LIGHTNESS, not only hue.
     *
     * This is the assertion that would have caught the original problem. Three ramps can hold
     * completely different hex values and still read as one colour when all three sit near
     * black — hue is barely perceptible at 5% lightness on a phone. So the mid-stop of the
     * three faces must span a real range, and Verve's must be clearly the lightest.
     */
    const luma = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    };
    const mid = (stops: string[]) => luma(stops[Math.floor(stops.length / 2)]!);
    const visa = mid(faces[0]![1]);
    const mastercard = mid(faces[1]![1]);
    const verve = mid(faces[2]![1]);

    expect(verve, 'Verve must be the light face — that contrast is what makes a carousel readable')
      .toBeGreaterThan(Math.max(mastercard, visa) + 0.04);
    // And the old failure mode: three faces all crushed into near-black.
    expect(Math.max(verve, mastercard, visa)).toBeGreaterThan(0.1);
  });

  it('drives the face from the scheme, with currency only as a fallback', () => {
    /*
     * Currency-driven was the actual bug: a Mastercard and a Verve of the same currency were
     * identical BY CONSTRUCTION. A card's scheme is what it is; the currency is what it holds.
     *
     * The currency branches survive on purpose — `card_type` is nullable, so cards issued
     * before the scheme was recorded have none and still need a face. They are reachable only
     * after all three schemes have been ruled out.
     */
    const at = CARD.indexOf('stops: terminated');
    const chain = CARD.slice(at, CARD.indexOf('locations:', at));
    for (const scheme of ['VISA_STOPS', 'MASTERCARD_STOPS', 'VERVE_STOPS']) {
      expect(
        chain.indexOf(scheme),
        `${scheme} must be chosen before the currency fallback`,
      ).toBeLessThan(chain.indexOf('BURGUNDY_STOPS'));
    }
    expect(chain).toContain('GRAPHITE_STOPS');
  });

  it('keeps the white Visa mark bottom-right and the watermark behind it', () => {
    // Both already existed; asserted so the new face cannot be shipped without them.
    expect(CARD).toContain("network === 'VISA'");
    expect(CARD).toMatch(/<VisaMark width=\{38\} \/>/);
    expect(CARD).toContain('PulsePayMarkWhite');
  });

  it('passes the real card type in, not a hardcoded network', () => {
    expect(CARD).toContain('getCardTheme(card.currency, card.status, card.cardType)');
  });
});

/* ── 2. Both transfer screens authorise the same way ───────────────────────────── */

describe('PulsePay-to-PulsePay authorises like a bank transfer', () => {
  const internal = code('app', 'send-internal.tsx');
  const external = code('app', 'send-external.tsx');

  it('both use the same sheet', () => {
    /*
     * Reported as "the PulsePay to PulsePay transfer PIN side is not like the normal bank".
     * It was not: the bank transfer reviewed the payment and took the PIN in one sheet, and
     * the internal transfer pushed a bare full-screen keypad — so the FREE rail looked like
     * the lesser product on the two screens a customer is most likely to compare.
     */
    expect(internal).toContain('<CheckoutSheet');
    expect(external).toContain('<CheckoutSheet');
  });

  it('the internal screen no longer has a separate PIN step', () => {
    expect(internal).not.toContain('<PinStepUp');
    expect(internal).not.toMatch(/'pin'/);
  });

  it('both pass the same authorisation props', () => {
    for (const [name, src] of [['internal', internal], ['external', external]] as const) {
      const at = src.indexOf('<CheckoutSheet');
      const el = src.slice(at, src.indexOf('/>', at));
      expect(el, `${name}: biometricScope`).toContain('biometricScope="transfer"');
      expect(el, `${name}: onAuthorize`).toContain('onAuthorize=');
      expect(el, `${name}: processing`).toContain('processing={loading}');
      expect(el, `${name}: error`).toContain('error={pinError}');
      expect(el, `${name}: sourceBalance`).toContain('sourceBalance=');
    }
  });

  it('the internal sheet states the fee rather than omitting it', () => {
    // "Free" is the selling point of this rail; a missing fee row invites the question.
    const at = internal.indexOf('<CheckoutSheet');
    expect(internal.slice(at, internal.indexOf('/>', at))).toContain("value: 'Free'");
  });

  it('names the recipient it resolved, since there is no bank to show', () => {
    const at = internal.indexOf('<CheckoutSheet');
    expect(internal.slice(at, internal.indexOf('/>', at))).toContain('recipient?.name');
  });
});

/* ── 3. Card controls need the PIN, both directions ────────────────────────────── */

describe('changing spend controls is PIN-authorised', () => {
  const detail = code('app', 'card-detail.tsx');

  it('the client collects a PIN before patching', () => {
    expect(detail).toContain("'controls-pin'");
    expect(detail).toMatch(/onComplete=\{\(pin\) => submitControls\(pin\)\}/);
  });

  it('sends the PIN WITH the change, never verifying it first', () => {
    const at = detail.indexOf('const submitControls');
    const body = detail.slice(at, detail.indexOf('} finally {', at));
    expect(body).toMatch(/\.\.\.\(pin \? \{ pin \} : \{\}\)/);
    expect(body).not.toMatch(/verifyPin\(/);
  });

  it('abandons a pending change if the customer backs out', () => {
    // So a half-authorised control cannot linger and be applied by a later, unrelated PIN.
    expect(detail).toMatch(/mode === 'controls-pin'.*setPendingControls\(null\)/);
  });

  it('no longer claims the endpoint is ungated', () => {
    /*
     * The old note said "No PIN — and that is the server's position too. Every one of these
     * is RESTRICTIVE or trivially reversible." The second sentence was a good principle and
     * still holds — for FREEZE, which stays instant. The premise was wrong: raising a limit
     * or re-enabling online payments increases what can be spent with no further
     * authorisation.
     */
    expect(detail).not.toMatch(/Card controls\. No PIN/);
  });
});

describe('describeControlChange: the prompt says which change', () => {
  it('names the direction, not just the setting', () => {
    /*
     * "Allow online payments" and "Block online payments" are different decisions. Both need
     * the PIN, but only one increases exposure — and a prompt the customer cannot evaluate is
     * one they learn to approve reflexively.
     */
    expect(describeControlChange({ onlinePaymentsEnabled: true }, '0296')).toBe(
      'Allow online payments on your card ending 0296.',
    );
    expect(describeControlChange({ onlinePaymentsEnabled: false }, '0296')).toBe(
      'Block online payments on your card ending 0296.',
    );
  });

  it('calls removing the ceiling what it is', () => {
    // `null` means "no limit" — the most exposure-increasing change on the screen, so it is
    // named as an action rather than as an absence.
    expect(describeControlChange({ spendingLimitUsd: null }, '0296')).toBe(
      'Remove the per-transaction limit on your card ending 0296.',
    );
  });

  it('states a new ceiling with separators', () => {
    expect(describeControlChange({ spendingLimitUsd: 50000 }, '0296')).toBe(
      'Set the per-transaction limit to 50,000 on your card ending 0296.',
    );
  });

  it('reads as a sentence when two things change at once', () => {
    expect(describeControlChange({ onlinePaymentsEnabled: false, contactlessEnabled: false }, '6637')).toBe(
      'Block online payments and block contactless payments on your card ending 6637.',
    );
  });

  it('names the card, since a customer may hold several', () => {
    expect(describeControlChange({ contactlessEnabled: true }, '6637')).toContain('ending 6637');
  });

  it('never produces a blank summary', () => {
    /*
     * The one outcome that must be impossible: a PIN prompt with no stated action is
     * indistinguishable from a phishing prompt.
     */
    for (const patch of [null, undefined, {}, { spendingLimitUsd: 'not-a-number' }]) {
      const out = describeControlChange(patch as never, '0296');
      expect(out.length).toBeGreaterThan(20);
      expect(out).toContain('0296');
    }
  });
});
