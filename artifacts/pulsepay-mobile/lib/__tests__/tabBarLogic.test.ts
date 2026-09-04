/**
 * The floating dock's geometry and its auto-hide state machine.
 *
 * ## Why these are worth testing at all
 *
 * The auto-hide rule has one catastrophic failure mode: **a navigation bar the customer cannot get
 * back.** If the dock hides and no subsequent input reveals it, the only remaining way out of the
 * screen is the OS back gesture, and on the Home tab there is nothing to go back to. That is an
 * app that appears to have locked itself, on a product people use to move money. So the tests
 * below are mostly about the ways back, not about the hiding.
 *
 * The geometry has a quieter failure: a highlight that drifts off the tab it is highlighting, or
 * `NaN` in a transform, which blanks the view silently rather than erroring.
 *
 * ## Why they are pure-function tests and not component tests
 *
 * There are no component tests in this app — React Native's Flow-typed source defeats the Vitest
 * transform. That is precisely why this logic lives in a module of its own; see the docblock on
 * `lib/tabBarLogic.ts`. The wiring that cannot be unit-tested is covered by source assertions in
 * `floatingDock.test.ts`.
 */
import { describe, expect, it } from 'vitest';

import {
  DOCK_HIDE_DISTANCE,
  DOCK_MIN_OVERFLOW,
  DOCK_REVEAL_AT_TOP,
  DOCK_REVEAL_DISTANCE,
  INITIAL_DOCK_SCROLL_STATE,
  PILL_MAX_WIDTH,
  nextDockScrollState,
  pillGeometry,
} from '../tabBarLogic';

/** A screen with plenty to scroll through, so auto-hide is permitted. */
const TALL = { contentHeight: 3000, viewportHeight: 800 };
/** Maximum legitimate offset for TALL. */
const TALL_MAX = TALL.contentHeight - TALL.viewportHeight;

const visible = (anchor: number) => ({ anchor, hidden: false });
const isHidden = (anchor: number) => ({ anchor, hidden: true });

describe('the dock starts visible', () => {
  it('and its initial state says so', () => {
    expect(INITIAL_DOCK_SCROLL_STATE.hidden).toBe(false);
  });
});

describe('hiding on a downward scroll', () => {
  it('hides once the customer has scrolled past the threshold', () => {
    const next = nextDockScrollState(visible(100), 100 + DOCK_HIDE_DISTANCE + 1, TALL);
    expect(next.hidden).toBe(true);
  });

  it('does NOT hide on a scroll shorter than the threshold', () => {
    // A dock that flinches at every stray pixel is worse than one that does not move.
    const next = nextDockScrollState(visible(100), 100 + DOCK_HIDE_DISTANCE - 1, TALL);
    expect(next.hidden).toBe(false);
  });

  it('accumulates a slow, sustained scroll instead of resetting each frame', () => {
    /*
     * The bug this pins. If the anchor were simply "the previous offset", a customer scrolling
     * two points per frame would never register a delta bigger than two and the dock would never
     * hide. The anchor tracks the LOWEST offset seen while visible, so slow travel adds up.
     */
    let state = visible(100);
    for (let y = 102; y <= 100 + DOCK_HIDE_DISTANCE; y += 2) {
      state = nextDockScrollState(state, y, TALL);
      expect(state.hidden, `hid too early at ${y}`).toBe(false);
    }
    state = nextDockScrollState(state, 100 + DOCK_HIDE_DISTANCE + 2, TALL);
    expect(state.hidden).toBe(true);
  });

  it('is reluctant to hide and eager to reveal', () => {
    // Asymmetric on purpose: the cost of hiding too soon is a customer reaching for navigation
    // that is not there. The cost of revealing too soon is 60pt of dock over idle content.
    expect(DOCK_HIDE_DISTANCE).toBeGreaterThan(DOCK_REVEAL_DISTANCE);
  });
});

describe('every way back', () => {
  it('a small upward scroll brings it straight back', () => {
    const next = nextDockScrollState(isHidden(500), 500 - DOCK_REVEAL_DISTANCE - 1, TALL);
    expect(next.hidden).toBe(false);
  });

  it('scrolling to the top brings it back regardless of direction', () => {
    /*
     * The reliable way back for somebody who does not know the dock hides on scroll: go to the
     * top of the screen, which is a gesture everybody has.
     */
    expect(nextDockScrollState(isHidden(2000), 0, TALL).hidden).toBe(false);
    expect(nextDockScrollState(isHidden(2000), DOCK_REVEAL_AT_TOP, TALL).hidden).toBe(false);
  });

  it('navigating to a screen with nothing to scroll forces it back', () => {
    /*
     * THE trap. Arriving on a short screen while the dock is hidden would leave it off-screen with
     * no scroll available to recover it — no upward gesture, no top to return to. On the Home tab
     * that is an app with no navigation and nowhere to go.
     */
    const short = { contentHeight: 700, viewportHeight: 800 };
    expect(nextDockScrollState(isHidden(400), 0, short).hidden).toBe(false);
    expect(nextDockScrollState(isHidden(400), 50, short).hidden).toBe(false);
  });

  it('treats a barely-overflowing screen as not scrollable', () => {
    /*
     * A screen a stray finger can nudge by a few points is not a screen worth hiding navigation
     * on, and the customer could not scroll back far enough to recover it.
     */
    const barely = { contentHeight: 800 + DOCK_MIN_OVERFLOW - 1, viewportHeight: 800 };
    expect(nextDockScrollState(visible(0), 60, barely).hidden).toBe(false);
  });

  it('survives garbage metrics rather than hiding on them', () => {
    // A zero-height viewport occurs for a frame during layout. `NaN` arithmetic must not resolve
    // to "hidden".
    expect(nextDockScrollState(visible(0), 500, { contentHeight: NaN, viewportHeight: 800 }).hidden)
      .toBe(false);
    expect(nextDockScrollState(visible(0), 500, { contentHeight: 0, viewportHeight: 0 }).hidden)
      .toBe(false);
  });
});

describe('rubber-band overscroll is not a scroll gesture', () => {
  it('bouncing past the bottom does not hide the dock', () => {
    // iOS lets you drag beyond the end. That release springs back, so hiding on it would show a
    // dock flicking out and in for no input the customer would call a scroll.
    const next = nextDockScrollState(visible(TALL_MAX), TALL_MAX + 120, TALL);
    expect(next.hidden).toBe(false);
  });

  it('bouncing above the top does not count as reaching the top', () => {
    // A negative offset must not re-anchor the state at a position that does not exist.
    const next = nextDockScrollState(isHidden(900), -80, TALL);
    expect(next.hidden).toBe(true);
    expect(next.anchor).toBe(900);
  });
});

describe('the state machine does no needless work', () => {
  it('returns the SAME object when nothing should change', () => {
    /*
     * Identity, not equality. The provider skips writing to the shared value when the state is
     * unchanged — at 60Hz that is the difference between one cross-thread write per direction
     * change and sixty per second.
     */
    const state = visible(100);
    expect(nextDockScrollState(state, 100, TALL)).toBe(state);
    const hiddenState = isHidden(900);
    expect(nextDockScrollState(hiddenState, 900, TALL)).toBe(hiddenState);
  });

  it('is idempotent — feeding the same offset twice changes nothing', () => {
    const once = nextDockScrollState(visible(100), 400, TALL);
    expect(nextDockScrollState(once, 400, TALL)).toBe(once);
  });
});

describe('the sliding pill', () => {
  const TRACK = 328; // 360pt screen less two 16pt margins.
  const COUNT = 5;

  it('sits within its own slot for every tab', () => {
    for (let i = 0; i < COUNT; i++) {
      const { width, x } = pillGeometry(i, COUNT, TRACK);
      const slot = TRACK / COUNT;
      expect(x, `tab ${i} starts before its slot`).toBeGreaterThanOrEqual(i * slot - 0.001);
      expect(x + width, `tab ${i} overflows its slot`).toBeLessThanOrEqual((i + 1) * slot + 0.001);
    }
  });

  it('is centred in its slot, not left-aligned against it', () => {
    const slot = TRACK / COUNT;
    const { width, x } = pillGeometry(2, COUNT, TRACK);
    const leftGap = x - 2 * slot;
    const rightGap = (3 * slot) - (x + width);
    expect(leftGap).toBeCloseTo(rightGap, 5);
  });

  it('never exceeds the maximum width, however wide the screen', () => {
    // On a tablet a slot is enormous; a pill the width of a slot would read as a filled bar.
    const { width } = pillGeometry(0, COUNT, 1200);
    expect(width).toBeLessThanOrEqual(PILL_MAX_WIDTH);
  });

  it('returns zeroes rather than NaN before the track has been measured', () => {
    /*
     * The dock renders once before `onLayout` reports a width. `NaN` in a `translateX` blanks the
     * view without erroring, which would present as the pill simply never appearing.
     */
    for (const track of [0, -1, NaN, Infinity]) {
      const { width, x } = pillGeometry(0, COUNT, track);
      expect(Number.isFinite(width), `width for track=${track}`).toBe(true);
      expect(Number.isFinite(x), `x for track=${track}`).toBe(true);
    }
    expect(pillGeometry(0, COUNT, 0)).toEqual({ width: 0, x: 0 });
  });

  it('clamps an out-of-range index instead of positioning off the track', () => {
    // `findIndex` returns -1 for a focused route that is not in the visible list, which can happen
    // for a frame while routes are being filtered.
    const last = pillGeometry(COUNT - 1, COUNT, TRACK);
    expect(pillGeometry(-1, COUNT, TRACK)).toEqual(pillGeometry(0, COUNT, TRACK));
    expect(pillGeometry(99, COUNT, TRACK)).toEqual(last);
  });

  it('handles a single tab without dividing by zero', () => {
    const { width, x } = pillGeometry(0, 1, TRACK);
    expect(Number.isFinite(width)).toBe(true);
    expect(Number.isFinite(x)).toBe(true);
  });

  it('returns zeroes for no tabs at all', () => {
    expect(pillGeometry(0, 0, TRACK)).toEqual({ width: 0, x: 0 });
  });
});
