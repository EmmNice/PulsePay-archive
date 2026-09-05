/**
 * The Bank Transfer form scrolled with nothing on it.
 *
 * ## The cause
 *
 * `content.paddingBottom` was **120**, with a comment explaining it as clearance for a pay bar
 * that "is pinned and therefore covers the last ~100px of scroll content".
 *
 * That was true when written and stopped being true when the button was moved OUT of the
 * ScrollView — a fix for it rendering underneath the Android navigation bar, where the bottom
 * of the CTA was unreachable and tapping it hit Home. Once outside, the bar is a sibling in the
 * flex column with its own `insets.bottom` padding: it occupies its own space and covers
 * nothing. The 120px became dead air, and it was enough on its own to push a form that
 * otherwise fits onto a second screen.
 *
 * ## Why a test rather than just the fix
 *
 * The two facts that have to stay in agreement — where the button lives, and how much room the
 * scroll content reserves for it — are 240 lines apart, and the comment asserting the
 * relationship outlived the relationship. That is precisely the kind of thing a reader cannot
 * catch. The assertion below ties them together: reserve clearance only while the bar is
 * actually inside the scroll container.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SCREEN = path.join(__dirname, '..', '..', 'app', 'send-external.tsx');
const source = fs.readFileSync(SCREEN, 'utf8');
const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** The `content` style object, as written. */
function contentStyle(): string {
  const at = code.indexOf('content: {');
  expect(at, 'send-external.tsx should declare a `content` style').toBeGreaterThan(-1);
  return code.slice(at, code.indexOf('}', at) + 1);
}

const numberIn = (style: string, prop: string): number | null => {
  const m = style.match(new RegExp(`${prop}:\\s*(\\d+(?:\\.\\d+)?)`));
  return m ? Number(m[1]) : null;
};

describe('the pay bar is outside the scroll container', () => {
  it('renders after the ScrollView closes, not as its last child', () => {
    /*
     * The premise of everything below. If this ever moves back inside, the clearance
     * assertion must change with it — which is why it is asserted rather than assumed.
     */
    /*
     * The FIRST close, not the last: the bank-picker modal further down has a ScrollView of
     * its own that sits after the pay bar, so `lastIndexOf` finds the wrong one and the
     * assertion silently inverts.
     */
    const close = code.indexOf('</ScrollView>');
    expect(close).toBeGreaterThan(-1);
    expect(code.indexOf('styles.ctaBar')).toBeGreaterThan(close);
  });

  it('carries its own safe-area inset, so it clears the navigation bar', () => {
    // The original defect: no bottom inset AND inside a scroll container, so the button's
    // position depended on how much content happened to be above it.
    const close = code.indexOf('</ScrollView>');
    expect(code.slice(close)).toContain('insets.bottom');
    // Math.max covers a device reporting a zero inset, where flush-to-edge still looks wrong.
    expect(code.slice(close)).toMatch(/Math\.max\(insets\.bottom/);
  });
});

describe('the scroll content reserves no space it does not need', () => {
  it('does not pad the bottom for a button that is not there', () => {
    /*
     * The regression itself. A three-figure bottom padding on this screen means somebody has
     * re-added clearance for a pinned bar that pins itself — the exact dead air that made an
     * otherwise-fitting form scroll.
     */
    const bottom = numberIn(contentStyle(), 'paddingBottom');
    expect(bottom, '`content` should set an explicit paddingBottom').not.toBeNull();
    expect(
      bottom!,
      `content.paddingBottom is ${bottom}. The pay bar sits OUTSIDE the ScrollView and ` +
        `supplies its own inset, so anything beyond a small visual gap is dead space at the ` +
        `end of the form.`,
    ).toBeLessThanOrEqual(32);
  });

  it('still leaves a visible gap above the pay bar seam', () => {
    // Zero would butt the narration field against the hairline, which reads as clipped.
    expect(numberIn(contentStyle(), 'paddingBottom')!).toBeGreaterThanOrEqual(8);
  });

  it('lets short content fill the screen instead of clustering at the top', () => {
    /*
     * The other half of "too much space". Without flexGrow a form shorter than the viewport
     * sits under a band of empty background, which reads as unfinished rather than airy.
     */
    expect(contentStyle()).toContain('flexGrow: 1');
  });

  it('keeps the horizontal padding at the 16pt gutter', () => {
    const style = contentStyle();
    const horizontal = numberIn(style, 'paddingHorizontal') ?? numberIn(style, 'padding');
    expect(horizontal).toBe(16);
  });

  it('does not compound gaps across nesting levels', () => {
    /*
     * The gaps were 20/16/14 at three levels, and they add up: the space between the
     * recipients strip and the account bar was the sum of two of them. The section gap must
     * not exceed the container gap by more than a step, or the rhythm reads as drift.
     */
    const outer = numberIn(contentStyle(), 'gap');
    const sectionAt = code.indexOf('section: {');
    const section = numberIn(code.slice(sectionAt, code.indexOf('}', sectionAt) + 1), 'gap');
    expect(outer).not.toBeNull();
    expect(section).not.toBeNull();
    expect(outer!).toBeLessThanOrEqual(12);
    expect(section!).toBeLessThanOrEqual(12);
    expect(Math.abs(section! - outer!)).toBeLessThanOrEqual(4);
  });

  it('keeps the ScrollView, because the keyboard and large text still need it', () => {
    /*
     * "It should not scroll" means "it should fit at rest", not "it must never scroll". With
     * the keyboard up, at a large font scale, or on a 5.5" device a form that cannot scroll is
     * unusable rather than merely tight — so removing the container would trade a cosmetic
     * complaint for an unreachable Continue button.
     */
    expect(code).toContain('<ScrollView');
    expect(code).toContain('keyboardShouldPersistTaps="handled"');
  });
});

describe('the scroll container is explicitly sized', () => {
  it('pins the ScrollView to flex: 1 rather than relying on a default', () => {
    /*
     * The load-bearing part of the fix. Whether the pinned bar overlays the last field
     * depends on whether the ScrollView stops above it, and with no explicit flex that came
     * down to React Native's default sizing — unstatable, which is why 120px of clearance was
     * reserved in case. Explicit flex makes the answer checkable, and the clearance
     * unnecessary rather than merely unused.
     */
    expect(code).toMatch(/<ScrollView\s+style=\{styles\.flex\}/);
    const at = code.indexOf('flex: {');
    expect(at).toBeGreaterThan(-1);
    expect(code.slice(at, code.indexOf('}', at) + 1)).toContain('flex: 1');
  });
});
