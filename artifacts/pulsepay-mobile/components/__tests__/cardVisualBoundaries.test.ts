import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CARD_ITEM = path.resolve(__dirname, '../CardItem.tsx');
const source = fs.readFileSync(CARD_ITEM, 'utf8');

describe('the PulsePay colourways are untouched', () => {
  const PALETTES: Record<string, string[]> = {
    GRAPHITE_STOPS: ['#3A363D', '#322E35', '#28252B', '#2E2A31', '#38343B'],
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
    const match = source.match(/function getCardTheme\(([\s\S]*?)\) \{/);
    expect(match).toBeTruthy();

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
    expect(source).not.toMatch(/brandfetch/i);
    expect(source).not.toMatch(/cdn\./i);
  });

  it('renders no remote image at all', () => {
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
    expect(source).toContain('#FF5F00');
    expect(source).toContain('#EB001B');
    expect(source).toContain('#F79E1B');
  });

  it('still refuses to draw artwork for a network it has none for', () => {
    const fn = source.slice(source.indexOf('function NetworkMark'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toMatch(/network === 'MASTERCARD'/);
    expect(body).toMatch(/network === 'VISA'/);
    expect(body).toMatch(/cardType\?\.trim\(\) \|\| 'CARD'/);
  });
});
