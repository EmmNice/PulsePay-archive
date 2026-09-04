/**
 * The launch sequence: timings, phase overlap, reduced motion, and the hand-off rule.
 *
 * The hand-off is the part worth testing hardest. It decides when the brand animation
 * gives way to the app, and it has two failure directions that are both bad and both
 * invisible in a screenshot:
 *
 *   - hand off too early and the customer sees a loading state, which is the entire
 *     flicker chain this feature exists to remove;
 *   - hand off too late — or wait forever on a hung `/api/auth/me` — and a launch
 *     animation has become the slowest part of the app.
 *
 * Everything here is pure, so it is tested by calling it rather than by reading source.
 */
import { describe, expect, it } from 'vitest';

import {
  EASE_ENTRANCE,
  EASE_EXIT,
  EASE_GLIDE,
  FIELD_MOTE_COUNT,
  LAUNCH_AUTH_WAIT_CEILING_MS,
  LAUNCH_BRAND,
  LAUNCH_MARK_HANDOFF_SIZE,
  LAUNCH_MARK_SIZE,
  LAUNCH_SURFACE,
  MARK_PLANES,
  MARK_PLANE_COUNT,
  WORDMARK_TRACKING_FROM,
  WORDMARK_TRACKING_TO,
  cssBezier,
  handoffScale,
  handoffStartMs,
  isLaunchComplete,
  launchDurationMs,
  launchTimeline,
  phaseProgress,
  planeStartMs,
  shouldHandOff,
  variantFor,
} from '../launchSequence';

describe('the sequence is short enough to feel premium rather than slow', () => {
  it('runs under two seconds end to end', () => {
    // A launch animation that outstays its welcome stops reading as polish and starts
    // reading as a load screen. Two seconds is the outer limit for this to feel like a
    // flourish rather than a wait.
    expect(launchDurationMs('full')).toBeLessThanOrEqual(2000);
  });

  it('reduced motion is much shorter still', () => {
    expect(launchDurationMs('reduced')).toBeLessThan(launchDurationMs('full'));
    expect(launchDurationMs('reduced')).toBeLessThanOrEqual(800);
  });
});

describe('phases overlap, so it reads as one motion and not a queue of tricks', () => {
  const t = launchTimeline('full');

  it('the light rake starts while the last plane is still arriving', () => {
    // If the rake waited for the mark to finish, the light would look like a separate
    // effect applied afterwards instead of catching the mark as it folds.
    const lastPlaneEnds = planeStartMs('full', MARK_PLANE_COUNT - 1) + t.planes.duration;
    expect(t.rake).not.toBeNull();
    expect(t.rake!.start).toBeLessThan(lastPlaneEnds);
  });

  it('the wordmark starts before the rake finishes', () => {
    expect(t.rake).not.toBeNull();
    expect(t.wordmark.start).toBeLessThan(t.rake!.start + t.rake!.duration);
  });

  it('the planes start after the field has begun opening', () => {
    expect(t.planes.start).toBeGreaterThan(t.field.start);
    expect(t.planes.start).toBeLessThan(t.field.start + t.field.duration);
  });
});

describe('the settle is real stillness, not padding', () => {
  const t = launchTimeline('full');

  it('nothing is still animating when the settle begins', () => {
    /*
     * The brief asked for the logo to be "crisp and completely stable before
     * transitioning". That is only true if every phase has finished by the time settle
     * starts — otherwise the hand-off begins over a mark that is still moving.
     */
    const ends = [
      t.field.start + t.field.duration,
      planeStartMs('full', MARK_PLANE_COUNT - 1) + t.planes.duration,
      t.rake!.start + t.rake!.duration,
      t.wordmark.start + t.wordmark.duration,
    ];
    for (const end of ends) {
      expect(end).toBeLessThanOrEqual(t.settle.start);
    }
  });

  it('holds long enough to register as deliberate', () => {
    expect(t.settle.duration).toBeGreaterThanOrEqual(250);
  });

  it('the hand-off begins exactly when the settle ends — no dead gap', () => {
    expect(t.handoff.start).toBe(t.settle.start + t.settle.duration);
  });
});

describe('the planes fold deepest-first', () => {
  it('orders bowl, face, descender', () => {
    // The depth read depends on this: the shadowed plane must establish the fold before
    // the lit one arrives, or the mark looks like two flat shapes stacking.
    expect(MARK_PLANES).toEqual(['bowl', 'face', 'descender']);
    expect(MARK_PLANE_COUNT).toBe(MARK_PLANES.length);
  });

  it('staggers each plane by the timeline stagger', () => {
    const { start, stagger } = launchTimeline('full').planes;
    expect(planeStartMs('full', 0)).toBe(start);
    expect(planeStartMs('full', 1)).toBe(start + stagger);
    expect(planeStartMs('full', 2)).toBe(start + 2 * stagger);
  });

  it('collapses the stagger entirely under reduced motion', () => {
    for (let i = 0; i < MARK_PLANE_COUNT; i++) {
      expect(planeStartMs('reduced', i)).toBe(0);
    }
  });
});

describe('reduced motion shows the destination, not the journey', () => {
  const t = launchTimeline('reduced');

  it('has no travelling highlight at all', () => {
    expect(t.rake).toBeNull();
  });

  it('places everything at its final value immediately', () => {
    // Zero-duration phases mean every interpolator reads 1 from the first frame, so
    // nothing translates, scales or folds.
    expect(phaseProgress(t.field, 0)).toBe(1);
    expect(phaseProgress(t.planes, 0)).toBe(1);
    expect(phaseProgress(t.wordmark, 0)).toBe(1);
  });

  it('still gives the brand a moment rather than cutting straight to login', () => {
    /*
     * Someone who asked their OS for less motion has not asked to be shown less of the
     * product. Cutting instantly would make the accessibility setting feel like a
     * downgrade — and an instant cut between two screens is itself a jarring motion.
     */
    expect(t.settle.duration).toBeGreaterThan(0);
    expect(t.handoff.duration).toBeGreaterThan(0);
  });

  it('is selected from the OS preference', () => {
    expect(variantFor({ reduceMotion: true })).toBe('reduced');
    expect(variantFor({ reduceMotion: false })).toBe('full');
  });
});

describe('phaseProgress', () => {
  const phase = { start: 100, duration: 200 };

  it('clamps at both ends so any phase can be read at any time', () => {
    expect(phaseProgress(phase, 0)).toBe(0);
    expect(phaseProgress(phase, 100)).toBe(0);
    expect(phaseProgress(phase, 200)).toBeCloseTo(0.5);
    expect(phaseProgress(phase, 300)).toBe(1);
    expect(phaseProgress(phase, 10_000)).toBe(1);
  });

  it('is 0 for a phase that does not exist, so a missing rake is simply absent', () => {
    expect(phaseProgress(null, 500)).toBe(0);
  });

  it('never returns a value outside 0..1', () => {
    for (const t of [-500, 0, 99, 100, 150, 299, 300, 5000]) {
      const p = phaseProgress(phase, t);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
    }
  });
});

describe('the hand-off waits for the session check, but not forever', () => {
  const full = handoffStartMs('full');

  it('does not hand off before the brand moment is complete', () => {
    // Even with auth already resolved, the sequence gets its full run — otherwise a
    // warm start would flash a quarter of a logo and cut away.
    expect(shouldHandOff({ variant: 'full', elapsedMs: 0, authResolved: true })).toBe(false);
    expect(shouldHandOff({ variant: 'full', elapsedMs: full - 1, authResolved: true })).toBe(false);
  });

  it('hands off the moment both conditions are met', () => {
    expect(shouldHandOff({ variant: 'full', elapsedMs: full, authResolved: true })).toBe(true);
  });

  it('holds on the settled logo while the session check is still running', () => {
    /*
     * This is the behaviour that removes the flicker chain: rather than dissolving into
     * a spinner, the reveal simply stays on its final, still frame. A customer on slow
     * signal sees a stable logo, which looks intentional, instead of a loading state.
     */
    expect(shouldHandOff({ variant: 'full', elapsedMs: full, authResolved: false })).toBe(false);
    expect(shouldHandOff({ variant: 'full', elapsedMs: full + 500, authResolved: false })).toBe(
      false,
    );
  });

  it('gives up on a hung session check at the ceiling', () => {
    /*
     * `isLoading` is gated on a real network round trip. Without a ceiling, a dead
     * connection would trap the customer behind a brand animation indefinitely — the
     * launch experience becoming the slowest part of the app, which is the one thing it
     * must never be.
     */
    expect(
      shouldHandOff({
        variant: 'full',
        elapsedMs: LAUNCH_AUTH_WAIT_CEILING_MS - 1,
        authResolved: false,
      }),
    ).toBe(false);
    expect(
      shouldHandOff({ variant: 'full', elapsedMs: LAUNCH_AUTH_WAIT_CEILING_MS, authResolved: false }),
    ).toBe(true);
  });

  it('the ceiling is comfortably longer than the animation and still short in human terms', () => {
    expect(LAUNCH_AUTH_WAIT_CEILING_MS).toBeGreaterThan(launchDurationMs('full'));
    expect(LAUNCH_AUTH_WAIT_CEILING_MS).toBeLessThanOrEqual(5000);
  });

  it('applies the same rule on the reduced timeline, at its own hand-off point', () => {
    const reduced = handoffStartMs('reduced');
    expect(reduced).toBeLessThan(full);
    expect(shouldHandOff({ variant: 'reduced', elapsedMs: reduced - 1, authResolved: true })).toBe(
      false,
    );
    expect(shouldHandOff({ variant: 'reduced', elapsedMs: reduced, authResolved: true })).toBe(true);
  });
});

describe('isLaunchComplete', () => {
  it('is never complete before the hand-off has started', () => {
    expect(
      isLaunchComplete({ variant: 'full', elapsedMs: 99_999, handoffStartedAtMs: null }),
    ).toBe(false);
  });

  it('completes one hand-off duration after the hand-off began', () => {
    const { duration } = launchTimeline('full').handoff;
    const startedAt = 1600;
    expect(
      isLaunchComplete({ variant: 'full', elapsedMs: startedAt + duration - 1, handoffStartedAtMs: startedAt }),
    ).toBe(false);
    expect(
      isLaunchComplete({ variant: 'full', elapsedMs: startedAt + duration, handoffStartedAtMs: startedAt }),
    ).toBe(true);
  });
});

describe('the hand-off lands on the size the auth screen already uses', () => {
  it('scales the lock-up down to Logo size="md"', () => {
    /*
     * `login.tsx` renders `<Logo size="md" />`, whose mark is 36px. The reveal ends at
     * exactly that size so the two read as one object being set down rather than a big
     * logo being replaced by a small one. Derived, not hardcoded — change either size
     * and the hand-off stays correct.
     */
    expect(LAUNCH_MARK_HANDOFF_SIZE).toBe(36);
    expect(handoffScale()).toBeCloseTo(36 / LAUNCH_MARK_SIZE);
  });

  it('reveals the mark larger than any in-app usage', () => {
    // This is the one moment the mark is the whole subject; `Logo` tops out at 48.
    expect(LAUNCH_MARK_SIZE).toBeGreaterThan(48);
    expect(handoffScale()).toBeLessThan(1);
  });

  it('contracts the wordmark INTO the brand tracking rather than out of it', () => {
    // Arriving at the logo's real letter-spacing is the point; ending anywhere else
    // would mean the animation settles on something that is not the logo.
    expect(WORDMARK_TRACKING_TO).toBe(-0.5);
    expect(WORDMARK_TRACKING_FROM).toBeGreaterThan(WORDMARK_TRACKING_TO);
  });
});

describe('easing curves are shared with the web CSS', () => {
  it('emits valid cubic-bezier() for every curve', () => {
    for (const curve of [EASE_ENTRANCE, EASE_GLIDE, EASE_EXIT]) {
      expect(cssBezier(curve)).toMatch(/^cubic-bezier\(-?[\d.]+, -?[\d.]+, -?[\d.]+, -?[\d.]+\)$/);
    }
  });

  it('the entrance curve is front-loaded — fast off the mark, long settle', () => {
    // This is what makes motion read as expensive rather than mechanical. A large y1
    // against a small x1 is the signature of that shape.
    const [x1, y1] = EASE_ENTRANCE;
    expect(y1).toBeGreaterThan(x1 * 3);
  });

  it('the exit is not an ease-in, because yanking the brand away is the cheap look', () => {
    const [x1, y1] = EASE_EXIT;
    expect(y1).toBeLessThanOrEqual(x1);
  });

  it('every curve stays within the x range CSS and Reanimated both accept', () => {
    for (const [x1, , x2] of [EASE_ENTRANCE, EASE_GLIDE, EASE_EXIT]) {
      expect(x1).toBeGreaterThanOrEqual(0);
      expect(x1).toBeLessThanOrEqual(1);
      expect(x2).toBeGreaterThanOrEqual(0);
      expect(x2).toBeLessThanOrEqual(1);
    }
  });
});

describe('restraint', () => {
  it('uses few enough motes to read as depth rather than as particles', () => {
    // "Avoid random particles" was explicit. Six deterministic drifts, not a storm.
    expect(FIELD_MOTE_COUNT).toBeLessThanOrEqual(8);
    expect(FIELD_MOTE_COUNT).toBeGreaterThan(0);
  });

  it('rakes the light across the mark exactly once', () => {
    // One pass. A repeating shimmer is the thing that makes a splash screen look cheap.
    const t = launchTimeline('full');
    expect(t.rake).not.toBeNull();
    expect(t.rake!.duration).toBeGreaterThan(0);
    expect(t.rake!.start + t.rake!.duration).toBeLessThanOrEqual(t.settle.start);
  });
});

describe('the launch surface matches the native splash exactly', () => {
  it('carries the same background colours the splash config uses', () => {
    /*
     * If these drift from `app.json`'s splash `backgroundColor` and from `--background`,
     * the hand-off from the OS splash to the reveal shows a step change — which is
     * precisely the flash this feature exists to remove. `launch-surface.test.ts` on the
     * web side and the app.json assertion below keep all three honest.
     */
    /*
     * Deliberately hardcoded, even though the next test derives the same thing from `app.json`.
     * This one is the ANCHOR: changing the launch surface should require editing a test, so it
     * cannot happen as a side effect of a palette tweak. The agreement check below is what stops
     * the two drifting once a change is intended.
     *
     * `dark` moved from `#0F1115` to `#000000` when the dark palette adopted a true-black
     * background per the Tier-1 brief. Both `app.json` and `--background` moved with it — this
     * test failing is exactly how that coupling was caught.
     */
    expect(LAUNCH_SURFACE.light).toBe('#FFF6F5');
    expect(LAUNCH_SURFACE.dark).toBe('#000000');
  });

  it('agrees with the splash screen configured in app.json', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const appJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../app.json'), 'utf8'),
    ) as {
      expo: { plugins: unknown[] };
    };
    const splash = appJson.expo.plugins.find(
      (p): p is [string, { backgroundColor: string; dark?: { backgroundColor: string } }] =>
        Array.isArray(p) && p[0] === 'expo-splash-screen',
    );
    expect(splash).toBeDefined();
    expect(splash![1].backgroundColor).toBe(LAUNCH_SURFACE.light);
    expect(splash![1].dark?.backgroundColor).toBe(LAUNCH_SURFACE.dark);
  });

  it('carries the brand coral, which is the same in both schemes', () => {
    expect(LAUNCH_BRAND.primary).toBe('#D86552');
  });

  it('agrees with constants/colors.ts rather than restating it', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const src = fs.readFileSync(path.resolve(__dirname, '../../constants/colors.ts'), 'utf8');
    expect(src).toContain(LAUNCH_BRAND.primary);
    expect(src).toContain(LAUNCH_BRAND.deepLight);
    expect(src).toContain(LAUNCH_BRAND.deepDark);
    expect(src).toContain(LAUNCH_SURFACE.light);
    expect(src).toContain(LAUNCH_SURFACE.dark);
  });
});
