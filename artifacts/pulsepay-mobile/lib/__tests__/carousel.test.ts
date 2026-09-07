/**
 * The carousel index can never point at a card that is not there.
 *
 * The quick-action row on the Cards tab funds, freezes and manages whichever card
 * the carousel says is active. So "which index is active" is not a presentation
 * detail — it decides which card a money-moving button operates on, and an index
 * that runs off either end of the list resolves to `undefined` and silently turns
 * "Fund" into "Create a card".
 *
 * Every case below is a way the naive expression `Math.round(x / width)` — which is
 * what web's carousel uses and what this was nearly written as — produces an index
 * that is not a position in the list.
 */
import { describe, it, expect } from 'vitest';
import {
  clampPageIndex,
  pageDotLabel,
  pageIndexFromOffset,
  pageOffset,
} from '../carousel';

const W = 390; // iPhone 14 logical width, one page.

describe('pageIndexFromOffset: the page a scroll offset is on', () => {
  it('reads exact page boundaries', () => {
    expect(pageIndexFromOffset(0, W, 3)).toBe(0);
    expect(pageIndexFromOffset(W, W, 3)).toBe(1);
    expect(pageIndexFromOffset(W * 2, W, 3)).toBe(2);
  });

  it('rounds to the nearer page mid-gesture', () => {
    // Paging animates to a boundary, but momentum-end can fire a pixel or two out
    // and a slow drag can be released anywhere.
    expect(pageIndexFromOffset(W * 0.49, W, 3)).toBe(0);
    expect(pageIndexFromOffset(W * 0.51, W, 3)).toBe(1);
    expect(pageIndexFromOffset(W + 2, W, 3)).toBe(1);
  });

  it('survives a rubber-band overscroll past the first page', () => {
    /*
     * iOS reports a negative offset while the list is pulled beyond its start.
     * `Math.round(-160 / 390)` is -0, which indexes fine by luck; a harder pull
     * gives -1, which does not. Both must be page 0.
     */
    expect(pageIndexFromOffset(-160, W, 3)).toBe(0);
    expect(pageIndexFromOffset(-600, W, 3)).toBe(0);
    // -0 is not === 0 under Object.is, and this value is compared against a
    // freshly initialised 0 to decide whether to re-render.
    expect(Object.is(pageIndexFromOffset(-160, W, 3), 0)).toBe(true);
  });

  it('survives an overscroll past the last page', () => {
    expect(pageIndexFromOffset(W * 3, W, 3)).toBe(2);
    expect(pageIndexFromOffset(W * 99, W, 3)).toBe(2);
  });

  it('returns 0 for an empty list rather than -1', () => {
    // `pageCount - 1` is the clamp's upper bound, and for an empty list that is
    // -1. Returning it would make `cards[-1]` the active card.
    expect(pageIndexFromOffset(0, W, 0)).toBe(0);
    expect(pageIndexFromOffset(W * 4, W, 0)).toBe(0);
  });

  it('never returns NaN or Infinity for a degenerate page width', () => {
    /*
     * `useWindowDimensions` is reliable, but a width of 0 for one frame during a
     * rotation or a foldable unfold divides to Infinity, and `cards[Infinity]` is
     * undefined. NaN propagates further: it fails every comparison silently, so
     * the dots would stop highlighting anything at all.
     */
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
    // Terminating the third of three cards is not a scroll event. Nothing
    // recomputes from the offset, because the offset did not change.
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
    /*
     * The dots and the scroll handler have to agree. If a tap could scroll past
     * the content, the momentum handler would then clamp the index back and the
     * highlighted dot would not be the card on screen.
     */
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
    // Sighted customers get the shape change. Without this, a screen-reader
    // customer gets a row of buttons named nothing.
    expect(pageDotLabel(0, 3)).toBe('Card 1 of 3');
    expect(pageDotLabel(2, 3)).toBe('Card 3 of 3');
  });

  it('never announces "Card 0" or a position past the end', () => {
    expect(pageDotLabel(-1, 3)).toBe('Card 1 of 3');
    expect(pageDotLabel(5, 3)).toBe('Card 3 of 3');
    expect(pageDotLabel(0, 0)).toBe('Card 1 of 1');
  });
});
