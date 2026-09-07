/**
 * Paged-carousel arithmetic, in one place and free of React.
 *
 * ## Why this is a module and not four lines inside a component
 *
 * Mobile had no carousel at all before this — grepping the whole app for
 * `pagingEnabled`, `snapToInterval`, `decelerationRate` and `dots` returned
 * nothing. The Cards tab stacked cards vertically, so a customer with four cards
 * scrolled past three of them to reach the fourth, and nothing on screen said how
 * many there were.
 *
 * Web already solved it in `pages/VirtualCards.tsx`, and the whole of its logic is
 * one expression: `Math.round(el.scrollLeft / el.clientWidth)`. That expression is
 * where paged carousels go wrong, in ways that are invisible until they happen on a
 * real device:
 *
 *   - a rubber-band overscroll reports a NEGATIVE offset on iOS, so the raw
 *     division yields -0.4 and `Math.round` yields -0 — then `cards[-0]` is fine
 *     but `cards[-1]` from a harder pull is `undefined`, and the quick-action row
 *     below the carousel starts operating on nothing.
 *   - overscrolling past the last page reports an offset beyond the content, so the
 *     index runs off the end of the list.
 *   - deleting or terminating a card while the last page is showing leaves the
 *     active index pointing past the end of a now-shorter list.
 *   - a zero or NaN page width — one frame before `useWindowDimensions` reports,
 *     or on a measurement race — divides to Infinity or NaN.
 *
 * Every one of those is a one-line arithmetic guard and none of them is testable
 * through a component in this repo, because mobile has no renderer in its test
 * setup: the suite is pure logic plus source assertions. So the arithmetic lives
 * here where it can be exercised directly, and `components/CardCarousel.tsx` is
 * left as wiring. That is the same split `lib/layout.ts` already uses for screen
 * insets, and for the same reason.
 */

/**
 * Which page is showing, given a horizontal scroll offset.
 *
 * Returns an index that is always a valid position in a list of `pageCount`
 * items, or 0 when there are no pages to be on. Both overscroll directions and a
 * degenerate page width are handled here rather than at the call site.
 */
export function pageIndexFromOffset(
  offsetX: number,
  pageWidth: number,
  pageCount: number,
): number {
  // No pages, or a page width we cannot divide by. Either way there is one
  // answer, and it is not NaN.
  if (pageCount <= 0) return 0;
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 0;
  if (!Number.isFinite(offsetX)) return 0;

  return clampPageIndex(Math.round(offsetX / pageWidth), pageCount);
}

/**
 * The nearest index that actually exists in a list of `pageCount` items.
 *
 * Separate from `pageIndexFromOffset` because it is also needed when the list
 * itself changes underneath a stable offset — terminating the last of three cards
 * leaves an active index of 2 in a list of length 2, and that is not a scroll
 * event, so nothing would recompute it.
 */
export function clampPageIndex(index: number, pageCount: number): number {
  if (pageCount <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  // `| 0` rather than Math.floor: the input is already rounded, and this also
  // turns -0 into 0 so the value compares === with a freshly initialised 0.
  const whole = index | 0;
  if (whole < 0) return 0;
  if (whole > pageCount - 1) return pageCount - 1;
  return whole;
}

/**
 * The scroll offset that puts page `index` flush in view.
 *
 * Used when a dot is tapped. Clamped through the same helper as the scroll
 * handler so a tap can never target an offset a swipe could not reach.
 */
export function pageOffset(index: number, pageWidth: number, pageCount: number): number {
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 0;
  return clampPageIndex(index, pageCount) * pageWidth;
}

/**
 * What a screen reader says about a dot.
 *
 * Dots are the only thing telling a sighted customer there is more than one card,
 * so without a label they tell a VoiceOver or TalkBack customer nothing at all —
 * a row of unlabelled buttons. The position has to be spoken because that is the
 * entire information content of the control.
 */
export function pageDotLabel(index: number, pageCount: number): string {
  return `Card ${clampPageIndex(index, pageCount) + 1} of ${Math.max(pageCount, 1)}`;
}
