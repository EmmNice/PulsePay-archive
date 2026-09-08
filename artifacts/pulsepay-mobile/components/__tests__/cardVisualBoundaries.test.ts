/**
 * The card face is ours, and stays ours.
 *
 * Two constraints were stated explicitly and neither is expressible in the type
 * system, so they are pinned here as source-level assertions:
 *
 *   1. The PulsePay colourways are not to be changed. Not "roughly kept" — the exact
 *      stop values.
 *   2. Merchant branding, and Brandfetch in particular, belongs in the transaction
 *      feed BELOW the card. The card must never take its appearance from whoever the
 *      customer last paid.
 *
 * Both are the kind of thing a later "make the card pop" change breaks casually and
 * nobody notices until the person who asked for it sees a Netflix-red debit card.
 * Reading the file is crude, but it is the only way to assert "this module does not
 * depend on that one" without a bundler.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CARD_ITEM = path.resolve(__dirname, '../CardItem.tsx');
const source = fs.readFileSync(CARD_ITEM, 'utf8');

describe('the PulsePay colourways are untouched', () => {
  /*
   * Exact values, copied from the card as shipped. If a change is ever genuinely
   * intended, this test is the place it has to be argued for — which is the point.
   *
   * ── ARGUED AND CHANGED: the two live faces were re-tinted on instruction ──────
   *
   * `CORAL_STOPS` is gone and `BURGUNDY_STOPS` replaces it, and the currency mapping
   * swapped: NGN now takes graphite, USD takes the tinted face. The reasons, so this
   * is a decision on the record rather than a test somebody edited to go green:
   *
   *   - the old tinted ramp began at #F0563A — the brand's UI accent at full
   *     saturation. As a card finish it read flat and printed rather than premium,
   *     and it clashed with the coral app chrome it sat inside.
   *   - graphite moved to the NGN card because the naira card is the everyday one and
   *     reads as the flagship in black; the dollar card is the one that benefits from
   *     being distinguishable at a glance.
   *   - both ramps are now the SAME five-stop recipe, one tinted, so the pair reads as
   *     one product in two metals.
   *
   * What this test still guards is unchanged and is the part that matters: the
   * colourway is a fixed, small set driven ONLY by currency and status, and no
   * merchant, brand or logo can reach the card face (see the assertions below).
   * TERMINATED and FROZEN are untouched.
   */
  const PALETTES: Record<string, string[]> = {
    GRAPHITE_STOPS: ['#26262B', '#131316', '#08080A', '#101013', '#1C1C21'],
    BURGUNDY_STOPS: ['#7E1F2A', '#5E1520', '#3D0C15', '#4A1019', '#651822'],
    TERMINATED_STOPS: ['#2E2A29', '#262322', '#1F1D1C'],
    FROZEN_STOPS: ['#241A1B', '#2E2124', '#1D1617'],
  };

  for (const [name, stops] of Object.entries(PALETTES)) {
    it(`${name} still holds its original stops`, () => {
      const line = source.split('\n').find((l) => l.includes(`const ${name} =`));
      expect(line, `${name} is gone`).toBeTruthy();
      for (const stop of stops) {
        expect(line, `${name} lost ${stop}`).toContain(stop);
      }
    });
  }

  it('drives the colourway from currency, status and the card SCHEME only', () => {
    /*
     * The signature is the guarantee, and what it guards has been sharpened rather than
     * loosened.
     *
     * It used to require exactly `currency` and `status`. `network` joined them when Visa
     * got its own midnight-to-cobalt face, and the distinction that makes it safe is worth
     * stating: a NETWORK is what the card itself is — Visa, Mastercard, Verve — printed on
     * the plastic and chosen by the customer when they created it. A BRAND would be
     * whoever they last paid, and that is the thing this test exists to keep off the card
     * face. Adding the scheme does not open the door to a Netflix-red debit card; the
     * forbidden words below still are.
     *
     * It also fixed a real collision: before it, a Visa USD card and a Mastercard USD card
     * were the same burgundy, separable only by a 38px mark in the corner.
     */
    const match = source.match(/function getCardTheme\(([\s\S]*?)\) \{/);
    expect(match).toBeTruthy();

    /*
     * Comments stripped before the forbidden-word sweep. The docblock on `network` explains
     * that it is deliberately not called `brand` — so the word appears in the signature as
     * prose, and a raw sweep fails on the documentation of the rule it is enforcing. What
     * is under test is the parameters themselves.
     */
    const params = match![1]!.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(params).toMatch(/currency/);
    expect(params).toMatch(/status/);
    expect(params).toMatch(/network/);
    expect(params).not.toMatch(/merchant|brand|logo/i);
  });
});

describe('no merchant branding reaches the card face', () => {
  it('imports nothing merchant- or logo-related', () => {
    const imports = source
      .split('\n')
      .filter((l) => /^\s*import\b/.test(l) || /^\s*}\s*from\s/.test(l))
      .join('\n');
    expect(imports).not.toMatch(/merchant/i);
    expect(imports).not.toMatch(/billerLogos|useBillerBrands|cardMerchants/);
  });

  it('names no logo CDN', () => {
    // Card artwork is local vector. A remote host here means a card that renders
    // differently, or not at all, depending on the network.
    expect(source).not.toMatch(/brandfetch/i);
    expect(source).not.toMatch(/cdn\./i);
  });

  it('renders no remote image at all', () => {
    /*
     * Everything on the card is drawn: `react-native-svg` for the marks,
     * `expo-linear-gradient` for the fills. No `<Image>`, so there is no state in
     * which part of the card is missing while something loads — which is the whole
     * reason the marks are vector rather than assets.
     */
    expect(source).not.toMatch(/from 'expo-image'/);
    expect(source).not.toMatch(/<Image\b/);
    expect(source).not.toMatch(/\buri:/);
  });
});

describe('the network marks are vector and honest', () => {
  it('draws Visa and Mastercard rather than typing their names', () => {
    expect(source).toMatch(/function VisaMark/);
    expect(source).toMatch(/function MastercardMark/);
  });

  it('keeps the Mastercard interlock as a third colour', () => {
    /*
     * `#FF5F00` is the lens where the circles cross. Without it the mark is two
     * translucent discs whose overlap colour depends on the gradient behind them.
     */
    expect(source).toContain('#FF5F00');
    expect(source).toContain('#EB001B');
    expect(source).toContain('#F79E1B');
  });

  it('still refuses to draw artwork for a network it has none for', () => {
    /*
     * The pre-existing rule, and it matters more now that two networks ARE drawn:
     * printing a network logo on a card issued by a different network tells a
     * customer their card works somewhere it does not. Verve is the live case and
     * must stay as text.
     */
    const fn = source.slice(source.indexOf('function NetworkMark'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    // An explicit check per drawn network, and a text fallback for everything else.
    expect(body).toMatch(/network === 'MASTERCARD'/);
    expect(body).toMatch(/network === 'VISA'/);
    expect(body).toMatch(/cardType\?\.trim\(\) \|\| 'CARD'/);
  });
});
