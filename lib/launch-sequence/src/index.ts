/**
 * The PulsePay launch sequence ("Aperture"): timings, easing curves and the hand-off
 * decision for the brand reveal on cold launch. Pure data and functions, no imports.
 *
 * Shared so mobile (Reanimated) and web (CSS in the pre-React shell, generated at build
 * time by `shell/shells.mjs`) use the same numbers. Phases, in order: field bloom, the
 * three planes folding in (deepest first), one light rake, wordmark, a still settle,
 * then the hand-off to the login screen. The full run is under two seconds.
 */

/**
 * Cubic-bézier control points, usable as `Easing.bezier(...curve)` in Reanimated and
 * `cubic-bezier(...)` in CSS.
 */
export type Bezier = readonly [number, number, number, number];

/** Entrance: fast start, long deceleration, close to exponential-out. */
export const EASE_ENTRANCE: Bezier = [0.16, 1, 0.3, 1];

/** Glide: symmetric ease-in-out, used by the light rake as it crosses the mark. */
export const EASE_GLIDE: Bezier = [0.4, 0, 0.2, 1];

/** Exit: gentle at both ends, for the hand-off. */
export const EASE_EXIT: Bezier = [0.45, 0, 0.55, 1];

/** The curve as a CSS `cubic-bezier(...)` string. */
export function cssBezier(curve: Bezier): string {
  return `cubic-bezier(${curve.join(', ')})`;
}

/** A window on the timeline, in milliseconds from launch. */
export type Phase = {
  readonly start: number;
  readonly duration: number;
};

/** The staggered phase for the mark's three planes. */
export type StaggeredPhase = Phase & {
  /** Delay added per plane, so plane `i` starts at `start + i * stagger`. */
  readonly stagger: number;
};

export type LaunchTimeline = {
  readonly field: Phase;
  readonly planes: StaggeredPhase;
  /** `null` under reduced motion: there is no travelling highlight at all. */
  readonly rake: Phase | null;
  readonly wordmark: Phase;
  /** Nothing animates during this window. */
  readonly settle: Phase;
  readonly handoff: Phase;
};

export type LaunchVariant = 'full' | 'reduced';

/**
 * The full sequence. Phases overlap: the rake starts while the last plane is still
 * folding, and the wordmark before the rake ends. `settle` keeps the logo still for
 * 320ms before the hand-off.
 */
const FULL: LaunchTimeline = {
  field: { start: 0, duration: 520 },
  planes: { start: 140, duration: 520, stagger: 90 },
  rake: { start: 620, duration: 520 },
  wordmark: { start: 780, duration: 460 },
  settle: { start: 1240, duration: 320 },
  handoff: { start: 1560, duration: 300 },
};

/**
 * Reduced motion: zero-duration phases put everything in its final state at t=0, then
 * a short hold and a cross-fade. No movement and no rake.
 */
const REDUCED: LaunchTimeline = {
  field: { start: 0, duration: 0 },
  planes: { start: 0, duration: 0, stagger: 0 },
  rake: null,
  wordmark: { start: 0, duration: 0 },
  settle: { start: 0, duration: 420 },
  handoff: { start: 420, duration: 200 },
};

export function launchTimeline(variant: LaunchVariant): LaunchTimeline {
  return variant === 'reduced' ? REDUCED : FULL;
}

/** Total wall-clock length, including the hand-off. */
export function launchDurationMs(variant: LaunchVariant): number {
  const t = launchTimeline(variant);
  return t.handoff.start + t.handoff.duration;
}

/** When the hand-off begins, the earliest the auth screen may appear. */
export function handoffStartMs(variant: LaunchVariant): number {
  return launchTimeline(variant).handoff.start;
}

/** Number of planes (paths) in `PulsePayMark`. */
export const MARK_PLANE_COUNT = 3;

/**
 * The planes in reveal order, matching the paths in `PulsePayMark` and `Logo.tsx`.
 * `bowl` must come first for the depth effect.
 */
export const MARK_PLANES = ['bowl', 'face', 'descender'] as const;
export type MarkPlane = (typeof MARK_PLANES)[number];

/** Start time for plane `index`, given the timeline's stagger. */
export function planeStartMs(variant: LaunchVariant, index: number): number {
  const { start, stagger } = launchTimeline(variant).planes;
  return start + index * stagger;
}

/** Mark size during the reveal, in px. Larger than any in-app `Logo` (max 48). */
export const LAUNCH_MARK_SIZE = 56;

/**
 * Mark size the hand-off scales to: `Logo size="md"`, as rendered by `login.tsx`.
 */
export const LAUNCH_MARK_HANDOFF_SIZE = 36;

/** Scale the lock-up animates to during hand-off. */
export function handoffScale(): number {
  return LAUNCH_MARK_HANDOFF_SIZE / LAUNCH_MARK_SIZE;
}

/**
 * The wordmark's real letter-spacing, from `Logo.tsx` and `PulsePayLockup`. The
 * animation runs from `WORDMARK_TRACKING_FROM` to this.
 */
export const WORDMARK_TRACKING_TO = -0.5;
export const WORDMARK_TRACKING_FROM = 2.4;

/** How many light motes drift in the field. */
export const FIELD_MOTE_COUNT = 6;

/**
 * Linear 0 to 1 progress of `phase` at `elapsed`, clamped at both ends. A zero-duration
 * phase returns 1 once started, which is how the reduced timeline jumps to its end state.
 */
export function phaseProgress(phase: Phase | null, elapsed: number): number {
  if (!phase) return 0;
  if (phase.duration <= 0) return elapsed >= phase.start ? 1 : 0;
  if (elapsed <= phase.start) return 0;
  if (elapsed >= phase.start + phase.duration) return 1;
  return (elapsed - phase.start) / phase.duration;
}

/**
 * Maximum time the reveal waits for the session check (`GET /api/auth/me`) before
 * handing off anyway, so a slow network does not hold the launch.
 */
export const LAUNCH_AUTH_WAIT_CEILING_MS = 4000;

export type HandoffInput = {
  readonly variant: LaunchVariant;
  /** Milliseconds since the reveal's first committed frame. */
  readonly elapsedMs: number;
  /** True once the cold-start session check has finished (`!isLoading`). */
  readonly authResolved: boolean;
};

/**
 * Whether the reveal should start handing off: the hand-off phase has been reached and
 * the session check has finished (or `LAUNCH_AUTH_WAIT_CEILING_MS` has passed), so the
 * screen underneath is the real destination rather than a loading state.
 */
export function shouldHandOff(input: HandoffInput): boolean {
  const { variant, elapsedMs, authResolved } = input;
  if (elapsedMs < handoffStartMs(variant)) return false;
  if (authResolved) return true;
  return elapsedMs >= LAUNCH_AUTH_WAIT_CEILING_MS;
}

/** True once the reveal has finished and can stop rendering entirely. */
export function isLaunchComplete(input: {
  variant: LaunchVariant;
  elapsedMs: number;
  handoffStartedAtMs: number | null;
}): boolean {
  if (input.handoffStartedAtMs === null) return false;
  const { duration } = launchTimeline(input.variant).handoff;
  return input.elapsedMs >= input.handoffStartedAtMs + duration;
}

/** Which timeline to run. */
export function variantFor(input: { reduceMotion: boolean }): LaunchVariant {
  return input.reduceMotion ? 'reduced' : 'full';
}

/**
 * The launch canvas colours. Must equal the native splash `backgroundColor` in
 * `app.json` and `--background` in `src/index.css`, or the splash hand-off flashes.
 */
export const LAUNCH_SURFACE = {
  light: '#FDFCFC',
  dark: '#1C1A1F',
} as const;

/** Brand coral, the same in both schemes. See `constants/colors.ts`. */
export const LAUNCH_BRAND = {
  primary: '#D86552',
  deepLight: '#D0472F',
  deepDark: '#D34E36',
} as const;
