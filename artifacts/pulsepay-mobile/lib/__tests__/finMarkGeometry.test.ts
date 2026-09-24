import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FIN_MARK_GEOMETRY, DETAIL_MIN_SIZE } from '../finMark';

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
    expect(DETAIL_MIN_SIZE).toBeGreaterThan(22);
  });

  it('draws the F from three shapes, so there is something left when the bars go', () => {
    expect(FIN_MARK_GEOMETRY.stem).toMatch(/^M/);
    expect(FIN_MARK_GEOMETRY.armTop).toMatch(/^M/);
    expect(FIN_MARK_GEOMETRY.armMid).toMatch(/^M/);
  });

  it('keeps every shape inside the 24x24 box', () => {
    const { containerFill, containerLine, bars } = FIN_MARK_GEOMETRY;
    expect(containerFill.x + containerFill.size).toBeLessThanOrEqual(24);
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
    const baselines = FIN_MARK_GEOMETRY.bars.map((b) => Number((b.y + b.height).toFixed(3)));
    expect(new Set(baselines).size).toBe(1);
  });
});
