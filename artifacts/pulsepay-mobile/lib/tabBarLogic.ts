/**
 * The floating dock's arithmetic and its auto-hide rule.
 *
 * ## Why this is a separate, pure module
 *
 * Two reasons, and the first is a hard constraint rather than a preference.
 *
 * **There are no component tests in this app.** React Native ships Flow-typed source that
 * defeats the Vitest transform, so nothing here can render a tree and assert on it — see the
 * docblock in `lib/__tests__/workletSafety.test.ts`, which exists because of a crash that no
 * other gate could have caught. Anything that needs testing therefore has to be a pure function
 * or a source assertion, and "where does the pill sit" and "when does the dock hide" both need
 * testing: the first is off-by-one-prone geometry, and the second is a state machine whose
 * failure mode is a navigation bar the customer cannot get back.
 *
 * **Nothing here may be called from a worklet.** `findWorkletViolations` forbids a worklet
 * calling any function imported from another module, because the worklets plugin cannot
 * workletize an import and the stub that arrives on the UI runtime aborts the thread — which is
 * how this app once shipped an Android build that would not open. So these run on the JS thread
 * and their RESULTS are written into shared values. That is the correct shape anyway.
 */

/** Space between the pill and the edge of the tab slot it sits in. */
export const PILL_SLOT_INSET = 6;

/** The pill never grows wider than this, however few tabs there are. */
export const PILL_MAX_WIDTH = 76;

/**
 * How far the customer must scroll DOWN before the dock hides.
 *
 * Deliberately larger than the reveal threshold. Hiding is reluctant and revealing is eager:
 * the cost of hiding a moment too early is a customer reaching for navigation that is not there,
 * and on a payments app that reads as the app having broken. The cost of revealing a moment too
 * early is 60pt of dock over content they were not reading.
 */
export const DOCK_HIDE_DISTANCE = 32;

/** How far UP is enough to bring it straight back. */
export const DOCK_REVEAL_DISTANCE = 12;

/** Within this distance of the top, the dock is always shown regardless of direction. */
export const DOCK_REVEAL_AT_TOP = 24;

/**
 * Extra content beyond the viewport before auto-hide is allowed at all.
 *
 * A screen whose content barely overflows can be scrolled a few points by a stray finger. Hiding
 * the navigation because of that — on a screen with nothing worth scrolling to — is all cost and
 * no benefit, and the dock could not be recovered by scrolling back up because there is nowhere
 * to scroll back from.
 */
export const DOCK_MIN_OVERFLOW = 120;

export interface DockScrollState {
  /**
   * The offset the current gesture is measured from.
   *
   * Not "the previous offset". It tracks the extreme in whichever direction we are waiting for:
   * the lowest offset seen while the dock is visible, the highest while it is hidden. That is
   * what lets a slow, sustained scroll accumulate past the threshold instead of resetting on
   * every frame, while a change of direction still registers immediately.
   */
  anchor: number;
  hidden: boolean;
}

export const INITIAL_DOCK_SCROLL_STATE: DockScrollState = { anchor: 0, hidden: false };

/**
 * Decide whether the dock should be hidden, given a new scroll offset.
 *
 * Pure and total: same inputs, same output, no clamping surprises. Returns the state unchanged
 * when nothing should move, so the caller can skip writing to a shared value.
 */
export function nextDockScrollState(
  state: DockScrollState,
  offsetY: number,
  metrics: { contentHeight: number; viewportHeight: number },
): DockScrollState {
  const overflow = metrics.contentHeight - metrics.viewportHeight;

  /*
   * Not enough to scroll through. Force it visible rather than leaving it wherever it was —
   * navigating to a short screen while the dock was hidden must not strand it off-screen.
   */
  if (!Number.isFinite(overflow) || overflow < DOCK_MIN_OVERFLOW) {
    return state.hidden || state.anchor !== 0 ? { anchor: 0, hidden: false } : state;
  }

  /*
   * Rubber-band overscroll, at either end, is not a scroll gesture and must not move the dock.
   * Bouncing past the bottom on iOS would otherwise hide it, and the release bouncing back would
   * read as a flicker. Checked before the top-reveal so a negative offset does not count as
   * "at the top" for anchoring purposes.
   */
  if (offsetY < 0 || offsetY > overflow) {
    return state.hidden ? { anchor: state.anchor, hidden: state.hidden } : state;
  }

  // Near the top the dock is always present. This is the reliable way back for a customer who
  // does not know it hid on scroll.
  if (offsetY <= DOCK_REVEAL_AT_TOP) {
    return state.hidden || state.anchor !== offsetY ? { anchor: offsetY, hidden: false } : state;
  }

  if (state.hidden) {
    if (state.anchor - offsetY > DOCK_REVEAL_DISTANCE) {
      return { anchor: offsetY, hidden: false };
    }
    const anchor = Math.max(state.anchor, offsetY);
    return anchor === state.anchor ? state : { anchor, hidden: true };
  }

  if (offsetY - state.anchor > DOCK_HIDE_DISTANCE) {
    return { anchor: offsetY, hidden: true };
  }
  const anchor = Math.min(state.anchor, offsetY);
  return anchor === state.anchor ? state : { anchor, hidden: false };
}

export interface PillGeometry {
  /** Pill width in points. */
  width: number;
  /** Pill left edge, relative to the dock's inner track. */
  x: number;
}

/**
 * Where the sliding highlight sits for a given tab.
 *
 * The track is divided into equal slots — the same division the touch targets use, so the pill
 * cannot drift away from the thing it is highlighting. Guards against a zero or unmeasured track
 * because the dock renders once before `onLayout` reports a width, and `NaN` in a transform
 * silently blanks the view rather than erroring.
 */
export function pillGeometry(
  index: number,
  count: number,
  trackWidth: number,
): PillGeometry {
  if (!Number.isFinite(trackWidth) || trackWidth <= 0 || count <= 0) {
    return { width: 0, x: 0 };
  }
  const slot = trackWidth / count;
  const clamped = Math.min(Math.max(index, 0), count - 1);
  const width = Math.min(Math.max(slot - PILL_SLOT_INSET * 2, 0), PILL_MAX_WIDTH);
  // Centred in its slot, so a pill narrower than the slot is not left-aligned against it.
  const x = clamped * slot + (slot - width) / 2;
  return { width, x };
}
