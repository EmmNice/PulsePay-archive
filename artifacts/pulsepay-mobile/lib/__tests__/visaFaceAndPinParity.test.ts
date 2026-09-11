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
  it('carries the oxblood-into-orange values it inherited from Mastercard', () => {
    /*
     * This asserted the midnight-blue triplet (#0B132B, #1C2541, #0052FF), specified for Visa
     * and built as specified. It was then measured to be invisible: production held no Visa
     * cards at all, so the only face designed for a scheme was the one nobody could see.
     *
     * The faces were reassigned on instruction — Mastercard takes the dashboard coral, Visa
     * takes the oxblood-into-orange face Mastercard was wearing, Verve takes a darker face than
     * the steel that was rejected. So the look that had been approved ships, on a different
     * scheme, and the blue is gone rather than sitting unused on a scheme nobody holds.
     */
    const line = CARD.split('\n').find((l) => l.includes('const VISA_STOPS'));
    expect(line, 'VISA_STOPS is missing').toBeTruthy();
    for (const stop of ['#8E2836', '#4A1019', '#FF5F00']) {
      expect(line, `VISA_STOPS lost ${stop}`).toContain(stop);
    }
    // And the blue is genuinely gone, not merely unreferenced.
    expect(CARD, 'the midnight ramp should be deleted, not orphaned').not.toContain('#0052FF');
  });

  it('gives Mastercard the dashboard colour, exactly', () => {
    /*
     * Instructed: "I want the Mastercard UI to look like this dashboard color". The three stops
     * are lifted verbatim from `BalanceCard`'s Pulse Coral ramp, so the card and the balance it
     * spends from are the same colour rather than two similar corals.
     */
    const line = CARD.split('\n').find((l) => l.includes('const MASTERCARD_STOPS'));
    expect(line).toBeTruthy();
    for (const stop of ['#D86552', '#C34430', '#9F3724']) {
      expect(line, `MASTERCARD_STOPS lost the dashboard's ${stop}`).toContain(stop);
    }

    /*
     * Read from the dashboard itself, so this is a comparison rather than a copy of a copy. If
     * the balance card is ever re-tinted, this fails and the card face is re-tinted with it —
     * which is the whole point of "look like the dashboard".
     */
    const balanceCard = code('components', 'BalanceCard.tsx');
    for (const stop of ['#D86552', '#C34430', '#9F3724']) {
      expect(balanceCard, `the dashboard no longer uses ${stop}`).toContain(stop);
    }
  });

  it('gives Verve a dark face, not the grey one that was rejected', () => {
    /*
     * The brushed steel (#525A64 → #7C8A99) was rejected for reading as grey plastic — a
     * mid-grey has no depth to catch.
     */
    const line = CARD.split('\n').find((l) => l.includes('const VERVE_STOPS'));
    expect(line).toBeTruthy();
    expect(line, 'the rejected steel is back').not.toContain('#525A64');
    expect(line, 'the rejected steel is back').not.toContain('#7C8A99');
  });

  /**
   * ── VERVE IS BLACK, NOT A DARK COLOUR ────────────────────────────────────────
   *
   * The second rejection of this face. "Obsidian with a blue-violet lift" was `#2B3245` at the
   * top-left and `#3D4A6B` in the corner — both plainly blue — and it was reported as
   * *"I think this verve card should be black colour"*.
   *
   * The lesson is why this test reads EVERY stop rather than the mid one. The existing lightness
   * assertion samples `stops[len/2]`, and at that index the ramp genuinely was near-black
   * (`#10131C`, luma 0.07). It passed while the face a customer actually saw was navy, because a
   * gradient does not spend its area at its middle stop: the first stop covers the top-left where
   * the PAN and holder name are read, and the last lights the whole bottom-right corner.
   *
   * So the property is neutrality across the whole ramp, expressed as the blue channel not being
   * allowed to run away from the red one. That is what separates "black metal catching light" from
   * "a dark blue card".
   */
  it('keeps every Verve stop neutral, so the face reads black rather than navy', () => {
    const line = CARD.split('\n').find((l) => l.includes('const VERVE_STOPS'))!;
    const stops = [...line.matchAll(/#([0-9A-Fa-f]{6})/g)].map((m) => m[1]!.toUpperCase());
    expect(stops.length, 'VERVE_STOPS should still be a five-stop ramp').toBe(5);

    for (const hex of stops) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);

      /*
       * 14 of headroom. Enough for the slight cool cast that makes it the "cool face" the silver
       * chip plate is keyed to, and far short of the 46 that made the rejected corner stop blue.
       */
      expect(
        b - r,
        `${hex} is a blue, not a black — its blue channel runs ${b - r} above red`,
      ).toBeLessThanOrEqual(14);

      // Genuinely dark: the lightest stop still has to read as black metal, not charcoal grey.
      expect(Math.max(r, g, b), `${hex} is too light for an obsidian face`).toBeLessThanOrEqual(64);
    }
  });

  it('holds the bright corner light to the corner rather than across the face', () => {
    /*
     * Now `#FF5F00` rather than `#0052FF`, but the rule is the ramp's and not the colour's: a
     * saturated stop spread across a card reads as plastic, and held to the last eighth of the
     * diagonal under the network mark it reads as metal catching light. Visa inherited both the
     * stops and this weighting from Mastercard.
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
    /*
     * Compared against the other two SCHEME faces, which is what a customer sees side by side.
     *
     * It used to be compared against `GRAPHITE_STOPS` and `BURGUNDY_STOPS` — the currency
     * fallbacks — and that now overlaps by design: Visa inherited Mastercard's oxblood, which
     * shares `#4A1019` with the legacy burgundy fallback. Those fallbacks only ever paint a card
     * whose scheme was never recorded, and two such cards sharing a face is honest, because we
     * do not know what they are. The invariant worth holding is that the three real faces differ.
     */
    const visa = stopsOf('VISA_STOPS');
    for (const other of ['MASTERCARD_STOPS', 'VERVE_STOPS']) {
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
    /*
     * Rewritten twice now, and the second rewrite is the lesson. It first pinned the literal
     * expression, then pinned "gold only via Mastercard" — and that second version broke the
     * moment Visa stopped being blue, because it had encoded the BRAND rather than the RULE.
     *
     * The rule is about temperature: silver on a cool ground, gold on a warm one. Both schemes
     * are warm now, so Verve's obsidian is the only face that may take silver, and it is the only
     * one that must never take gold.
     */
    const chip = CARD.slice(CARD.indexOf('chipVariant:'));
    const expr = chip.slice(0, chip.indexOf('as '));
    expect(expr, 'the cool face must take silver').toMatch(/isVerve[\s\S]{0,40}'silver'/);
    expect(expr, 'the cool face must never take gold').not.toMatch(/isVerve[\s\S]{0,20}'gold'/);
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

    /*
     * The invariant is the SPREAD, not which face happens to be lightest.
     *
     * This first said "Verve must be the lightest", which was true of the brushed steel and
     * became false the moment that steel was rejected for a dark face. That is the same mistake
     * as encoding a brand into the chip rule: it pinned one arrangement instead of the property
     * that makes any arrangement work.
     *
     * The property: no two faces may sit at the same lightness, and at least one must be clearly
     * light. Three ramps crushed into near-black is the original bug, and it does not matter which
     * of them is the bright one.
     */
    const sorted = [verve, mastercard, visa].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      expect(
        sorted[i]! - sorted[i - 1]!,
        'two faces sit at the same lightness — hue alone does not separate them on a phone',
      ).toBeGreaterThan(0.03);
    }
    // And the original failure mode: everything crushed into near-black.
    expect(sorted[sorted.length - 1]!, 'no face is light enough to contrast').toBeGreaterThan(0.1);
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
    /*
     * 48, not 38. The two marks used to be width-matched, which is the wrong axis: the
     * Mastercard mark is a symbol with a wordmark stacked under it (~32pt tall) and Visa is
     * a single line of type, so equal widths made Visa half the visual weight. The size is
     * pinned rather than left loose because "all three marks look like the same product"
     * is the requirement, and it is a requirement about numbers.
     */
    expect(CARD).toMatch(/<VisaMark width=\{48\} \/>/);
    expect(CARD).toContain('PulsePayMarkWhite');
  });

  it('gives Verve its own lockup rather than the text fallback', () => {
    /*
     * Every naira card is a Verve card, so the text fallback — the word VERVE in the app's
     * UI font — was not a fallback in practice, it was the branding on the default product.
     */
    expect(CARD).toContain("network === 'VERVE'");
    expect(CARD).toMatch(/<VerveMark height=\{26\} \/>/);
    // The measured brand colours, so a later "tidy the palette" cannot quietly recolour a
    // scheme mark: a wrong colour on a card face is a false claim about the instrument.
    expect(CARD).toContain('#00425F');
    expect(CARD).toContain('#EE312A');
    // Set in a real typeface, not hand-plotted glyphs — see the VerveMark note.
    expect(CARD).toContain('PlusJakartaSans_800ExtraBold');
  });

  it('registers the ExtraBold face the Verve wordmark needs', () => {
    /*
     * A missing font does not throw in React Native — it silently substitutes, and the mark
     * would ship in the wrong weight looking like a lookalike of itself.
     */
    const layout = code('app', '_layout.tsx');
    expect(layout).toContain('PlusJakartaSans_800ExtraBold');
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
