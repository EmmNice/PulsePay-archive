/**
 * Fin's mark is one logo, drawn twice.
 *
 * React Native cannot import the web component and there is no shared package for brand
 * geometry, so the coordinates exist in two files. That is exactly how PulsePay ended up
 * with two different primary logos once before — mobile drew a lightning bolt in a blue
 * square while web drew a geometric P — and nobody noticed until a customer used both
 * surfaces.
 *
 * So the numbers are compared by value here. If somebody nudges a coordinate in one file,
 * this fails instead of shipping two different Fins.
 *
 * The geometry deliberately lives in `lib/finMark.ts` rather than in the component: the
 * component imports `react-native-svg`, and importing that into Node fails outright, so a
 * test that reached for the component could not run at all. That is most likely why the
 * `mark-geometry.test.ts` promised in AnimatedPulsePayMark.tsx's docblock never existed.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FIN_MARK_GEOMETRY, DETAIL_MIN_SIZE } from '../finMark';

/**
 * The web copy, read as source and evaluated.
 *
 * Importing it is not an option: the file is TSX with JSX in it and a `@/` alias that
 * resolves inside the web package, so this extracts just the geometry literal — the one
 * thing that has to agree.
 */
function webGeometry(): unknown {
  const webFile = join(
    import.meta.dirname,
    '..', '..', '..',
    'pulsepay-web', 'src', 'components', 'brand', 'AssistMark.tsx',
  );
  const src = readFileSync(webFile, 'utf8');
  const start = src.indexOf('export const FIN_MARK_GEOMETRY = {');
  expect(start, 'web AssistMark.tsx no longer exports FIN_MARK_GEOMETRY').toBeGreaterThan(-1);
  const open = src.indexOf('{', start);
  // Walk the braces rather than regex the object: the literal contains nested objects and
  // an array, and a lazy regex would stop at the first inner `}`.
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  expect(end, 'could not find the end of the web geometry literal').toBeGreaterThan(open);
  const literal = src.slice(open, end + 1);
  // eslint-disable-next-line no-new-func
  return new Function(`return (${literal});`)();
}

describe('the Fin mark is the same shape on both platforms', () => {
  it('has geometry identical to the web copy, coordinate for coordinate', () => {
    expect(webGeometry()).toEqual(FIN_MARK_GEOMETRY);
  });

  it('agrees on the size below which detail is dropped', () => {
    const webFile = join(
      import.meta.dirname,
      '..', '..', '..',
      'pulsepay-web', 'src', 'components', 'brand', 'AssistMark.tsx',
    );
    const src = readFileSync(webFile, 'utf8');
    const m = /export const DETAIL_MIN_SIZE = (\d+)/.exec(src);
    expect(m, 'web AssistMark.tsx no longer exports DETAIL_MIN_SIZE').not.toBeNull();
    expect(Number(m![1])).toBe(DETAIL_MIN_SIZE);
  });
});

describe('the mark holds together at the size it actually has to work at', () => {
  it('drops the bars below the tab-bar threshold', () => {
    // The tab bar draws it at 22. The bars are drawn from 28.
    expect(DETAIL_MIN_SIZE).toBeGreaterThan(22);
  });

  it('draws the F from three shapes, so there is something left when the bars go', () => {
    /*
     * The reason the previous mark failed at tab size: it was ONLY the detail. Three tick
     * columns and a hairline, no letterform, so shrinking it left nothing legible behind.
     */
    expect(FIN_MARK_GEOMETRY.stem).toMatch(/^M/);
    expect(FIN_MARK_GEOMETRY.armTop).toMatch(/^M/);
    expect(FIN_MARK_GEOMETRY.armMid).toMatch(/^M/);
  });

  it('keeps every shape inside the 24x24 box', () => {
    /*
     * A path that overflows the viewBox is clipped, and clipping is invisible in review
     * because the mark still looks like a mark — it just looks slightly wrong.
     */
    const { containerFill, containerLine, bars } = FIN_MARK_GEOMETRY;
    expect(containerFill.x + containerFill.size).toBeLessThanOrEqual(24);
    // The outline is stroked ON the path, so half the stroke sits outside it.
    expect(containerLine.x - containerLine.strokeWidth / 2).toBeGreaterThanOrEqual(0);
    expect(containerLine.x + containerLine.size + containerLine.strokeWidth / 2)
      .toBeLessThanOrEqual(24);
    for (const b of bars) {
      expect(b.x + b.width).toBeLessThanOrEqual(24);
      expect(b.y + b.height).toBeLessThanOrEqual(24);
    }
  });

  it('draws the bars ascending, because a chart that descends says the opposite thing', () => {
    const heights = FIN_MARK_GEOMETRY.bars.map((b) => b.height);
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    expect(new Set(heights).size).toBe(heights.length);
  });

  it('sits the bars on one baseline', () => {
    // Bars that float at different bottoms read as blocks, not as a chart.
    const baselines = FIN_MARK_GEOMETRY.bars.map((b) => Number((b.y + b.height).toFixed(3)));
    expect(new Set(baselines).size).toBe(1);
  });
});
