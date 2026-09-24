import { describe, it, expect } from 'vitest';
import {
  clampPageIndex,
  pageDotLabel,
  pageIndexFromOffset,
  pageOffset,
} from '../carousel';

const W = 390;

describe('pageIndexFromOffset: the page a scroll offset is on', () => {
  it('reads exact page boundaries', () => {
    expect(pageIndexFromOffset(0, W, 3)).toBe(0);
    expect(pageIndexFromOffset(W, W, 3)).toBe(1);
    expect(pageIndexFromOffset(W * 2, W, 3)).toBe(2);
  });

  it('rounds to the nearer page mid-gesture', () => {
    expect(pageIndexFromOffset(W * 0.49, W, 3)).toBe(0);
    expect(pageIndexFromOffset(W * 0.51, W, 3)).toBe(1);
    expect(pageIndexFromOffset(W + 2, W, 3)).toBe(1);
  });

  it('survives a rubber-band overscroll past the first page', () => {
    expect(pageIndexFromOffset(-160, W, 3)).toBe(0);
    expect(pageIndexFromOffset(-600, W, 3)).toBe(0);
    expect(Object.is(pageIndexFromOffset(-160, W, 3), 0)).toBe(true);
  });

  it('survives an overscroll past the last page', () => {
    expect(pageIndexFromOffset(W * 3, W, 3)).toBe(2);
    expect(pageIndexFromOffset(W * 99, W, 3)).toBe(2);
  });

  it('returns 0 for an empty list rather than -1', () => {
    expect(pageIndexFromOffset(0, W, 0)).toBe(0);
    expect(pageIndexFromOffset(W * 4, W, 0)).toBe(0);
  });

  it('never returns NaN or Infinity for a degenerate page width', () => {
    for (const width of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const got = pageIndexFromOffset(W, width, 3);
      expect(Number.isInteger(got), `width ${width} gave ${got}`).toBe(true);
      expect(got).toBe(0);
    }
    expect(pageIndexFromOffset(Number.NaN, W, 3)).toBe(0);
  });
});

describe('clampPageIndex: the list can shrink under a stable offset', () => {
  it('pulls an index back inside a list that got shorter', () => {
    expect(clampPageIndex(2, 2)).toBe(1);
    expect(clampPageIndex(7, 3)).toBe(2);
  });

  it('leaves a valid index alone', () => {
    expect(clampPageIndex(0, 3)).toBe(0);
    expect(clampPageIndex(1, 3)).toBe(1);
    expect(clampPageIndex(2, 3)).toBe(2);
  });

  it('collapses an empty list to 0', () => {
    expect(clampPageIndex(0, 0)).toBe(0);
    expect(clampPageIndex(4, 0)).toBe(0);
  });

  it('rejects negatives and non-numbers', () => {
    expect(clampPageIndex(-1, 3)).toBe(0);
    expect(clampPageIndex(Number.NaN, 3)).toBe(0);
  });
});

describe('pageOffset: where a dot tap scrolls to', () => {
  it('is the page index times the page width', () => {
    expect(pageOffset(0, W, 3)).toBe(0);
    expect(pageOffset(2, W, 3)).toBe(W * 2);
  });

  it('cannot target an offset a swipe could not reach', () => {
    expect(pageOffset(9, W, 3)).toBe(W * 2);
    expect(pageOffset(-4, W, 3)).toBe(0);
  });

  it('is 0 when there is no width to multiply', () => {
    expect(pageOffset(2, 0, 3)).toBe(0);
    expect(pageOffset(2, Number.NaN, 3)).toBe(0);
  });
});

describe('pageDotLabel: the dots are the only statement of how many cards there are', () => {
  it('speaks a one-based position', () => {
    expect(pageDotLabel(0, 3)).toBe('Card 1 of 3');
    expect(pageDotLabel(2, 3)).toBe('Card 3 of 3');
  });

  it('never announces "Card 0" or a position past the end', () => {
    expect(pageDotLabel(-1, 3)).toBe('Card 1 of 3');
    expect(pageDotLabel(5, 3)).toBe('Card 3 of 3');
    expect(pageDotLabel(0, 0)).toBe('Card 1 of 1');
  });
});
