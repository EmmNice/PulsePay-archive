import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SCREEN = path.join(__dirname, '..', '..', 'app', 'send-external.tsx');
const source = fs.readFileSync(SCREEN, 'utf8');
const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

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
    const close = code.indexOf('</ScrollView>');
    expect(close).toBeGreaterThan(-1);
    expect(code.indexOf('styles.ctaBar')).toBeGreaterThan(close);
  });

  it('carries its own safe-area inset, so it clears the navigation bar', () => {
    const close = code.indexOf('</ScrollView>');
    expect(code.slice(close)).toContain('insets.bottom');
    expect(code.slice(close)).toMatch(/Math\.max\(insets\.bottom/);
  });
});

describe('the scroll content reserves no space it does not need', () => {
  it('does not pad the bottom for a button that is not there', () => {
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
    expect(numberIn(contentStyle(), 'paddingBottom')!).toBeGreaterThanOrEqual(8);
  });

  it('lets short content fill the screen instead of clustering at the top', () => {
    expect(contentStyle()).toContain('flexGrow: 1');
  });

  it('keeps the horizontal padding at the 16pt gutter', () => {
    const style = contentStyle();
    const horizontal = numberIn(style, 'paddingHorizontal') ?? numberIn(style, 'padding');
    expect(horizontal).toBe(16);
  });

  it('does not compound gaps across nesting levels', () => {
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
    expect(code).toContain('<ScrollView');
    expect(code).toContain('keyboardShouldPersistTaps="handled"');
  });
});

describe('the scroll container is explicitly sized', () => {
  it('pins the ScrollView to flex: 1 rather than relying on a default', () => {
    expect(code).toMatch(/<ScrollView\s+style=\{styles\.flex\}/);
    const at = code.indexOf('flex: {');
    expect(at).toBeGreaterThan(-1);
    expect(code.slice(at, code.indexOf('}', at) + 1)).toContain('flex: 1');
  });
});

const PINNED_BAR_SCREENS = ['send-external', 'cable', 'electricity', 'data-plans'] as const;

function screenCode(name: string): string {
  const file = path.join(__dirname, '..', '..', 'app', `${name}.tsx`);
  return fs
    .readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe.each(PINNED_BAR_SCREENS)('%s: a pinned bar needs no clearance', (name) => {
  const code = screenCode(name);

  it('pins its CTA outside the scroll container', () => {
    expect(code).toContain('styles.ctaBar');
    const close = Math.min(
      ...['</ScrollView>', '</KeyboardAwareScrollViewCompat>']
        .map((t) => code.indexOf(t))
        .filter((i) => i !== -1),
    );
    expect(Number.isFinite(close)).toBe(true);
    expect(code.indexOf('styles.ctaBar')).toBeGreaterThan(close);
  });

  it('gives that bar its own safe-area inset', () => {
    expect(code).toMatch(/Math\.max\(insets\.bottom/);
  });

  it('constrains its scroll container explicitly', () => {
    expect(code).toMatch(/<(?:ScrollView|KeyboardAwareScrollViewCompat)\s+style=\{styles\.flex\}/);
  });

  it('reserves no three-figure bottom padding anywhere', () => {
    const offenders = [...code.matchAll(/paddingBottom:\s*(\d{3,})/g)].map((m) => m[1]);
    expect(
      offenders,
      `${name} reserves ${offenders.join(', ')}px of bottom padding. Its pay bar pins itself ` +
        `and supplies its own inset, so that is dead space at the end of the form.`,
    ).toEqual([]);
  });

  it('lets short content fill the height', () => {
    const at = code.indexOf('content: {');
    expect(at).toBeGreaterThan(-1);
    expect(code.slice(at, code.indexOf('}', at) + 1)).toContain('flexGrow: 1');
  });
});
