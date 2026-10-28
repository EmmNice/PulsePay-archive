import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { QUICK_ACTIONS } from '../homeActions';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fontkit = require('fontkit');

const FONT_PATH = require.resolve(
  '@expo-google-fonts/plus-jakarta-sans/500Medium/PlusJakartaSans_500Medium.ttf',
);
const font = fontkit.openSync(FONT_PATH);

const FONT_SIZE = 10;
const LETTER_SPACING = -0.1;
const SCREEN_PADDING = 16;
const COLUMNS = 4;
// Each tile's card is inset 3 on each side inside its quarter of the row (a 6px gutter).
const TILE_INNER_PADDING = 3;

const MIN_SUPPORTED_WIDTH = 360;

function textWidth(text: string, fontSize = FONT_SIZE, tracking = LETTER_SPACING): number {
  const run = font.layout(text);
  return (run.advanceWidth / font.unitsPerEm) * fontSize + tracking * text.length;
}

function tileWidth(screenWidth: number): number {
  return (screenWidth - SCREEN_PADDING * 2) / COLUMNS - TILE_INNER_PADDING * 2;
}

const LABELS = QUICK_ACTIONS.map((a) => a.label);

describe('the label set is what we think it is', () => {
  it('includes the label that was reported as broken', () => {
    expect(LABELS).toContain('Subscriptions');
  });

  it('has eight actions, which is two full rows of the four-column grid', () => {
    expect(LABELS).toHaveLength(8);
    expect(LABELS.length % 4).toBe(0);
  });
});

describe('every label fits on one line at 360dp and above', () => {
  const WIDTHS = [360, 384, 393, 412, 428];

  for (const screenWidth of WIDTHS) {
    const avail = tileWidth(screenWidth);

    it.each(LABELS)(`${screenWidth}dp: "%s" fits in ${avail.toFixed(1)}px`, (label) => {
      expect(textWidth(label)).toBeLessThanOrEqual(avail);
    });
  }
});

describe('the longest label is the one that matters', () => {
  it('is "Subscriptions"', () => {
    const longest = [...LABELS].sort((a, b) => textWidth(b) - textWidth(a))[0];
    expect(longest).toBe('Subscriptions');
  });

  it('NEGATIVE CONTROL: at the old 12pt in the old padded box it did NOT fit', () => {
    const originalAvail = (MIN_SUPPORTED_WIDTH - SCREEN_PADDING * 2) / COLUMNS - 2 * 2;
    expect(textWidth('Subscriptions', 12, 0)).toBeGreaterThan(originalAvail);
  });

  it('NEGATIVE CONTROL: the first attempted fix could not survive font scaling', () => {
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    expect(textWidth('Subscriptions', 11 * 1.15)).toBeGreaterThan(avail);
  });

  it('fits at the shipped size with a real margin, not by a fraction of a pixel', () => {
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    const width = textWidth('Subscriptions');
    expect(avail - width).toBeGreaterThan(3);
  });
});

describe('system font scaling cannot reintroduce the clipping', () => {
  const CAP = 1.15;

  it.each(LABELS)('"%s" still fits at the capped multiplier on 360dp', (label) => {
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    expect(textWidth(label, FONT_SIZE * CAP)).toBeLessThanOrEqual(avail);
  });

  it('NEGATIVE CONTROL: uncapped scaling would break it again', () => {
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    expect(textWidth('Subscriptions', FONT_SIZE * 1.3)).toBeGreaterThan(avail);
  });

  it('the screen actually sets the cap', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(
      join(import.meta.dirname, '..', '..', 'app', '(tabs)', 'index.tsx'),
      'utf8',
    );
    expect(src).toMatch(/maxFontSizeMultiplier=\{1\.15\}/);
  });
});

describe('the limits of this guarantee, stated rather than implied', () => {
  it('now fits at 320dp too, at the default font scale', () => {
    expect(textWidth('Subscriptions')).toBeLessThanOrEqual(tileWidth(320));
  });

  it('but 320dp has no headroom for font scaling — the boundary, stated', () => {
    expect(textWidth('Subscriptions', FONT_SIZE * 1.15)).toBeGreaterThan(tileWidth(320));
  });

  it('a shorter label would fit at 11pt even at 1.3x scaling', () => {
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    expect(textWidth('Subscriptions', 11 * 1.3)).toBeGreaterThan(avail);
    for (const alt of ['Recurring', 'Auto Pay', 'Plans']) {
      expect(textWidth(alt, 11 * 1.3)).toBeLessThanOrEqual(avail);
    }
  });
});
