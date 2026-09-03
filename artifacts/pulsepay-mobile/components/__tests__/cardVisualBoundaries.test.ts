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
   */
  const PALETTES: Record<string, string[]> = {
    GRAPHITE_STOPS: ['#1A1A1C', '#0C0C0D', '#050505', '#0A0A0B', '#141416'],
    CORAL_STOPS: ['#F0563A', '#DA4A2E', '#B5371F', '#7E2417', '#5C180F'],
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

  it('drives the colourway from currency and status only', () => {
    /*
     * The signature is the guarantee. A merchant, a brand or a logo appearing as an
     * argument here is the change that turns a PulsePay card into a merchant-themed
     * one.
     */
    const match = source.match(/function getCardTheme\(([^)]*)\)/);
    expect(match).toBeTruthy();
    const params = match![1];
    expect(params).toMatch(/currency/);
    expect(params).toMatch(/status/);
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
