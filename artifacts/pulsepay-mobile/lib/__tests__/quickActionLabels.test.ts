/**
 * Every quick-action label fits on one line, MEASURED against the real font.
 *
 * ## The defect
 *
 * The owner reported: "that subscription the s is cut out." On the Home grid,
 * "Subscriptions" wrapped and left a lone "s" on the second line, which reads as a
 * rendering fault rather than as a label.
 *
 * ## Why this test is measured rather than eyeballed
 *
 * The first fix was a judgement call: drop the label from 12pt to 11pt and tighten
 * the tracking, with a comment claiming that "buys about two characters, which is
 * enough". Nobody had checked. "Enough" is a claim about glyph advance widths, a
 * percentage width, and a screen size — three numbers — and it is either true or
 * false for each device.
 *
 * Measuring it found the original guess was right for the owner's phone and WRONG
 * for small ones, which no amount of re-reading the stylesheet would have shown.
 *
 * The advance widths come from the actual TTF that ships in the bundle
 * (`PlusJakartaSans_500Medium`), so if the font, the label set, the font size, the
 * tracking or the tile width ever changes, this fails instead of shipping a clipped
 * word.
 */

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

/**
 * These must track `styles.actionLabel` and `styles.actionItem` in
 * `app/(tabs)/index.tsx`. They are duplicated deliberately: a test that imported
 * the stylesheet would pass whatever the stylesheet said, which is not a test.
 */
const FONT_SIZE = 10;
const LETTER_SPACING = -0.1;
/** `content: { paddingHorizontal: 20 }` — both sides. */
const SCREEN_PADDING = 20;
/** `actionItem: { width: '25%' }` — four per row. */
const COLUMNS = 4;
/**
 * `actionItem` has no horizontal padding, so the whole 25% is available to the label.
 *
 * Getting this wrong is how the first version of this test reported 80px of room on a
 * 360dp screen when the real figure was 76px — and then "proved" a configuration that
 * does not fit. The inner box, not the tile, is what text wraps inside.
 */
const TILE_INNER_PADDING = 0;

/**
 * The narrowest screen the grid is guaranteed on.
 *
 * 360dp, which is the most common Android width in Nigeria and is the width of the
 * device in the owner's screenshot. Measurement shows "Subscriptions" needs 10pt or
 * smaller to fit at 320dp, so the guarantee is stated honestly at 360 rather than
 * pretended at 320 — see the explicit test for that at the bottom.
 */
const MIN_SUPPORTED_WIDTH = 360;

/** Advance width in px, including React Native's per-character letterSpacing. */
function textWidth(text: string, fontSize = FONT_SIZE, tracking = LETTER_SPACING): number {
  const run = font.layout(text);
  return (run.advanceWidth / font.unitsPerEm) * fontSize + tracking * text.length;
}

/** Usable label width inside one tile at a given screen width. */
function tileWidth(screenWidth: number): number {
  return (screenWidth - SCREEN_PADDING * 2) / COLUMNS - TILE_INNER_PADDING * 2;
}

const LABELS = QUICK_ACTIONS.map((a) => a.label);

describe('the label set is what we think it is', () => {
  it('includes the label that was reported as broken', () => {
    // Guards against the test silently passing because the label was renamed or
    // the action removed — either would make every assertion below vacuous.
    expect(LABELS).toContain('Subscriptions');
  });

  it('has eight actions, which is two full rows of the four-column grid', () => {
    /*
     * Eight now that `Vault` is back, on request. It had been removed because its route was
     * `/vault-create` — a form for making a NEW vault, reached by tapping a tile named for the ones
     * you already have. The destination was the defect, not the shortcut, so it returns pointing at
     * the `/vault` hub.
     *
     * Eight is also the better number for the grid: seven left a ragged final row when expanded, and
     * two full rows of four is what the layout was designed around.
     *
     * This count is primarily a guard against the label set changing silently, which would make
     * every width assertion below vacuous.
     */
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
    // If a longer one is ever added, it becomes the constraint and the tests above
    // will catch it. This documents which label is currently load-bearing.
    const longest = [...LABELS].sort((a, b) => textWidth(b) - textWidth(a))[0];
    expect(longest).toBe('Subscriptions');
  });

  it('NEGATIVE CONTROL: at the old 12pt in the old padded box it did NOT fit', () => {
    /*
     * The proof that the change was necessary rather than cosmetic, reproducing the
     * ORIGINAL geometry: 12pt, no tracking adjustment, and the 2px inner padding the
     * tile used to have. That gave 76px of room for a 78.3px word on a 360dp screen,
     * so `numberOfLines={2}` broke it mid-word and orphaned the "s" — exactly as
     * photographed by the owner.
     */
    const originalAvail = (MIN_SUPPORTED_WIDTH - SCREEN_PADDING * 2) / COLUMNS - 2 * 2;
    expect(textWidth('Subscriptions', 12, 0)).toBeGreaterThan(originalAvail);
  });

  it('NEGATIVE CONTROL: the first attempted fix could not survive font scaling', () => {
    /*
     * 11pt fitted at the default scale, which is why it looked like a fix. At a 1.15x
     * system font multiplier it is wider than the tile — WIDER than the 12pt that
     * caused the original report — so the bug came back for anyone who had enlarged
     * their font. This is the assertion that forced the drop to 10pt.
     */
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    expect(textWidth('Subscriptions', 11 * 1.15)).toBeGreaterThan(avail);
  });

  it('fits at the shipped size with a real margin, not by a fraction of a pixel', () => {
    /*
     * A fix that fits by 0.2px is not a fix — font rasterisation, rounding and
     * hinting differ across devices. Requiring a few px of slack means the pass is
     * meaningful rather than lucky.
     */
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    const width = textWidth('Subscriptions');
    expect(avail - width).toBeGreaterThan(3);
  });
});

describe('system font scaling cannot reintroduce the clipping', () => {
  /*
   * The gap the original fix missed entirely.
   *
   * React Native's `allowFontScaling` defaults to TRUE, so a customer who has set a
   * larger system font size gets every label multiplied — and Android offers scales
   * well past 1.3x. At 1.3x an 11pt label renders at 14.3pt, which is wider than it
   * was at the ORIGINAL broken size, so the accessibility setting silently undid the
   * fix for exactly the users most likely to notice.
   *
   * `maxFontSizeMultiplier` caps that growth. It is a compromise: the label stops
   * scaling past the cap, which is a real accessibility cost, and it is preferable to
   * a word that shatters. The icon above each label carries the meaning too, and the
   * body text elsewhere in the app is unaffected.
   */
  const CAP = 1.15;

  it.each(LABELS)('"%s" still fits at the capped multiplier on 360dp', (label) => {
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    expect(textWidth(label, FONT_SIZE * CAP)).toBeLessThanOrEqual(avail);
  });

  it('NEGATIVE CONTROL: uncapped scaling would break it again', () => {
    // Demonstrates the cap is load-bearing rather than decorative.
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
    /*
     * An unplanned improvement, recorded because it was not true of the previous
     * attempt and is worth not losing.
     *
     * The 11pt version needed 71.7px and a 320dp tile offers 70px, so it wrapped on
     * small phones. Dropping to 10pt AND reclaiming the tile's 2px inner padding
     * brings it to 65.0px in 70px, so the smallest width in common use is covered
     * rather than knowingly excluded.
     */
    expect(textWidth('Subscriptions')).toBeLessThanOrEqual(tileWidth(320));
  });

  it('but 320dp has no headroom for font scaling — the boundary, stated', () => {
    /*
     * Asserted as FAILING, so the real edge of the guarantee lives in the one place
     * that cannot drift from the code.
     *
     * At 320dp a tile is 70px and a 1.15x-scaled 10pt label is 75.0px. So on a small
     * phone with enlarged system fonts the label still wraps to two lines — the space
     * for which is already reserved on every tile, so nothing overlaps or clips; it
     * shows the orphaned "s" again for that combination only.
     *
     * Fixing that too would mean 9pt, which is too small to read comfortably, or
     * renaming the action. Both are judgement calls that should be made deliberately
     * rather than discovered, which is what this test is for.
     */
    expect(textWidth('Subscriptions', FONT_SIZE * 1.15)).toBeGreaterThan(tileWidth(320));
  });

  it('a shorter label would fit at 11pt even at 1.3x scaling', () => {
    /*
     * Recorded because it is the owner's call, not a developer's: renaming the tile
     * removes the constraint entirely and buys back the two points of size.
     *
     * At 360dp, 11pt and a 1.3x multiplier — i.e. a comfortably larger label than we
     * ship today, at a font scale we do not currently support:
     *
     *   "Subscriptions" → 93.6px  ✗
     *   "Recurring"     → 64.8px  ✓
     *   "Auto Pay"      → 59.1px  ✓
     *   "Plans"         → 35.9px  ✓
     *
     * The word was kept because changing product wording is not a formatting decision.
     * If it is ever shortened, `fontSize` can go back up and the cap can be relaxed.
     */
    const avail = tileWidth(MIN_SUPPORTED_WIDTH);
    expect(textWidth('Subscriptions', 11 * 1.3)).toBeGreaterThan(avail);
    for (const alt of ['Recurring', 'Auto Pay', 'Plans']) {
      expect(textWidth(alt, 11 * 1.3)).toBeLessThanOrEqual(avail);
    }
  });
});
