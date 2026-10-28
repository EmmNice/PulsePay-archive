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

describe('a Visa card has its own face', () => {
  it('carries the oxblood-into-orange values it inherited from Mastercard', () => {
    const line = CARD.split('\n').find((l) => l.includes('const VISA_STOPS'));
    expect(line, 'VISA_STOPS is missing').toBeTruthy();
    for (const stop of ['#8E2836', '#4A1019', '#FF5F00']) {
      expect(line, `VISA_STOPS lost ${stop}`).toContain(stop);
    }
    expect(CARD, 'the midnight ramp should be deleted, not orphaned').not.toContain('#0052FF');
  });

  it('gives Mastercard the dashboard colour, exactly', () => {
    const line = CARD.split('\n').find((l) => l.includes('const MASTERCARD_STOPS'));
    expect(line).toBeTruthy();
    for (const stop of ['#D86552', '#C34430', '#9F3724']) {
      expect(line, `MASTERCARD_STOPS lost the dashboard's ${stop}`).toContain(stop);
    }

    // The balance now sits on the plain background, so the card's coral is anchored to the brand
    // primary token rather than to a dashboard gradient.
    const tokens = code('constants', 'colors.ts');
    expect(tokens).toContain("primary: '#D86552'");
  });

  it('gives Verve a dark face, not the grey one that was rejected', () => {
    const line = CARD.split('\n').find((l) => l.includes('const VERVE_STOPS'));
    expect(line).toBeTruthy();
    expect(line, 'the rejected steel is back').not.toContain('#525A64');
    expect(line, 'the rejected steel is back').not.toContain('#7C8A99');
  });

  it('keeps every Verve stop neutral, so the face reads graphite rather than navy', () => {
    const line = CARD.split('\n').find((l) => l.includes('const VERVE_STOPS'))!;
    const stops = [...line.matchAll(/#([0-9A-Fa-f]{6})/g)].map((m) => m[1]!.toUpperCase());
    expect(stops.length, 'VERVE_STOPS should still be a five-stop ramp').toBe(5);

    for (const hex of stops) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);

      expect(
        b - r,
        `${hex} is a blue, not a black — its blue channel runs ${b - r} above red`,
      ).toBeLessThanOrEqual(14);

      expect(Math.max(r, g, b), `${hex} is too light for an obsidian face`).toBeLessThanOrEqual(64);
    }
  });

  it('holds the bright corner light to the corner rather than across the face', () => {
    const line = CARD.split('\n').find((l) => l.includes('const VISA_LOCATIONS'));
    expect(line).toBeTruthy();
    const stops = [...line!.matchAll(/[\d.]+/g)].map((m) => Number(m[0]));
    expect(stops[stops.length - 1]).toBe(1);
    expect(stops[stops.length - 2]!).toBeGreaterThanOrEqual(0.85);
  });

  it('is distinct from both existing faces', () => {
    const stopsOf = (name: string) => {
      const line = CARD.split('\n').find((l) => l.includes(`const ${name} =`))!;
      return [...line.matchAll(/#[0-9A-Fa-f]{6}/g)].map((m) => m[0].toUpperCase());
    };
    const visa = stopsOf('VISA_STOPS');
    for (const other of ['MASTERCARD_STOPS', 'VERVE_STOPS']) {
      const overlap = stopsOf(other).filter((s) => visa.includes(s));
      expect(overlap, `${other} shares stops with VISA_STOPS`).toEqual([]);
    }
  });

  it('takes a NETWORK, which is not a brand', () => {
    const sig = CARD.match(/function getCardTheme\(([\s\S]*?)\) \{/)?.[1] ?? '';
    expect(sig).toMatch(/network/);
    expect(sig).not.toMatch(/merchant|brand|logo/i);
  });

  it('lets a dead or frozen card keep its state face', () => {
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
    const chip = CARD.slice(CARD.indexOf('chipVariant:'));
    const expr = chip.slice(0, chip.indexOf('as '));
    expect(expr, 'the cool face must take silver').toMatch(/isVerve[\s\S]{0,40}'silver'/);
    expect(expr, 'the cool face must never take gold').not.toMatch(/isVerve[\s\S]{0,20}'gold'/);
    expect(CARD).toContain('<EmvChip variant={theme.chipVariant} />');
  });

  it('every scheme customers actually hold has its own face', () => {
    const stopsOf = (name: string) => {
      const line = CARD.split('\n').find((l) => l.includes(`const ${name} =`));
      expect(line, `${name} is missing`).toBeTruthy();
      return [...line!.matchAll(/#[0-9A-Fa-f]{6}/g)].map((m) => m[0].toUpperCase());
    };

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

    const luma = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    };
    const mid = (stops: string[]) => luma(stops[Math.floor(stops.length / 2)]!);
    const visa = mid(faces[0]![1]);
    const mastercard = mid(faces[1]![1]);
    const verve = mid(faces[2]![1]);

    const sorted = [verve, mastercard, visa].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      expect(
        sorted[i]! - sorted[i - 1]!,
        'two faces sit at the same lightness — hue alone does not separate them on a phone',
      ).toBeGreaterThan(0.03);
    }
    expect(sorted[sorted.length - 1]!, 'no face is light enough to contrast').toBeGreaterThan(0.1);
  });

  it('drives the face from the scheme, with currency only as a fallback', () => {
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
    expect(CARD).toContain("network === 'VISA'");
    expect(CARD).toMatch(/<VisaMark width=\{48\} \/>/);
    expect(CARD).toContain('PulsePayMarkWhite');
  });

  it('gives Verve its own lockup rather than the text fallback', () => {
    expect(CARD).toContain("network === 'VERVE'");
    expect(CARD).toMatch(/<VerveMark height=\{26\} \/>/);
    expect(CARD).toContain('#00425F');
    expect(CARD).toContain('#EE312A');
    expect(CARD).toContain('PlusJakartaSans_800ExtraBold');
  });

  it('registers the ExtraBold face the Verve wordmark needs', () => {
    const layout = code('app', '_layout.tsx');
    expect(layout).toContain('PlusJakartaSans_800ExtraBold');
  });

  it('passes the real card type in, not a hardcoded network', () => {
    expect(CARD).toContain('getCardTheme(card.currency, card.status, card.cardType)');
  });
});

describe('PulsePay-to-PulsePay authorises like a bank transfer', () => {
  const internal = code('app', 'send-internal.tsx');
  const external = code('app', 'send-external.tsx');

  it('both use the same sheet', () => {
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
    const at = internal.indexOf('<CheckoutSheet');
    expect(internal.slice(at, internal.indexOf('/>', at))).toContain("value: 'Free'");
  });

  it('names the recipient it resolved, since there is no bank to show', () => {
    const at = internal.indexOf('<CheckoutSheet');
    expect(internal.slice(at, internal.indexOf('/>', at))).toContain('recipient?.name');
  });
});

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
    expect(detail).toMatch(/mode === 'controls-pin'.*setPendingControls\(null\)/);
  });

  it('no longer claims the endpoint is ungated', () => {
    expect(detail).not.toMatch(/Card controls\. No PIN/);
  });
});

describe('describeControlChange: the prompt says which change', () => {
  it('names the direction, not just the setting', () => {
    expect(describeControlChange({ onlinePaymentsEnabled: true }, '0296')).toBe(
      'Allow online payments on your card ending 0296.',
    );
    expect(describeControlChange({ onlinePaymentsEnabled: false }, '0296')).toBe(
      'Block online payments on your card ending 0296.',
    );
  });

  it('calls removing the ceiling what it is', () => {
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
    for (const patch of [null, undefined, {}, { spendingLimitUsd: 'not-a-number' }]) {
      const out = describeControlChange(patch as never, '0296');
      expect(out.length).toBeGreaterThan(20);
      expect(out).toContain('0296');
    }
  });
});
