/**
 * The PulsePay launch sequence — "Aperture".
 *
 * Timings, easing curves and the hand-off decision for the brand reveal that plays
 * on cold launch, before Login/Sign Up. Pure data and pure functions: no imports, no
 * platform assumptions, no side effects.
 *
 * ## Why a shared package rather than numbers in two codebases
 *
 * The mobile app animates this with Reanimated worklets; the web app animates it with
 * CSS keyframes in the pre-React shell, which paints before any JavaScript runs. Two
 * completely different renderers, one brand moment. If the numbers lived in both, they
 * would drift the way the logo itself drifted — mobile drew a lightning bolt while web
 * drew a geometric P, two unrelated marks under one name, for months. `Logo.tsx` still
 * carries the comment about it.
 *
 * `shell/shells.mjs` is evaluated at BUILD time, so the web CSS is generated from these
 * same constants rather than transcribing them. Change a duration here and both
 * surfaces move together.
 *
 * ## The concept
 *
 * The mark is already built like folded material: three separate planes — the bowl of
 * the P folding right in the deeper coral, the brighter left face of the arch, and the
 * descender. Nothing needed inventing. The sequence simply lets the logo assemble the
 * way its own geometry implies, and rakes one pass of light across the result.
 *
 *   1. FIELD     a soft coral bloom opens from centre over the splash colour
 *   2. PLANES    the three faces fold into place, deepest first, staggered
 *   3. RAKE      one controlled specular pass travels across the assembled mark
 *   4. WORDMARK  "PulsePay" rises as its letter-spacing contracts to true tracking
 *   5. SETTLE    everything stops. Dead still, crisp, at final scale.
 *   6. HANDOFF   the field dissolves and the lock-up eases toward where the login
 *                screen's own logo sits, so the auth screen emerges rather than cuts
 *
 * Deepest plane first is the one ordering choice worth defending: leading with the
 * shadowed face establishes the fold before the lit face arrives, so the mark reads as
 * one object catching light. Lit-face-first reads as two flat shapes stacking.
 *
 * ## Restraint is a requirement, not a style
 *
 * Total run is under two seconds, and phases overlap so it never feels like a queue of
 * separate tricks. The rake happens ONCE. There is no bounce, no spin, no flash, no
 * particle storm — the "motes" are six deterministic drifts derived from a single
 * progress value, not six animations, and they are barely visible by design.
 */

// ── Easing ──────────────────────────────────────────────────────────────────

/**
 * Cubic-bézier control points, in the order both platforms want them.
 *
 * Reanimated takes `Easing.bezier(...CURVE)` and CSS takes `cubic-bezier(...)`, so one
 * tuple serves both. Expressed as a readonly 4-tuple rather than a string because the
 * native side needs the numbers.
 */
export type Bezier = readonly [number, number, number, number];

/**
 * Entrance — very fast off the mark, then a long deceleration.
 *
 * This is the curve that makes motion read as expensive. A linear or `ease` entrance
 * looks mechanical at these durations; the long tail is what gives the planes weight
 * as they arrive. Close to an exponential-out.
 */
export const EASE_ENTRANCE: Bezier = [0.16, 1, 0.3, 1];

/**
 * Glide — symmetric ease-in-out, for something crossing the screen.
 *
 * Used by the light rake. A rake with an entrance curve would appear already at speed
 * at the left edge, which reads as a wipe rather than a travelling highlight.
 */
export const EASE_GLIDE: Bezier = [0.4, 0, 0.2, 1];

/**
 * Exit — gentle both ends, for the hand-off.
 *
 * Deliberately NOT an ease-in: yanking the brand away accelerating is the cheap
 * "transition" look. The lock-up should feel set down into the login screen.
 */
export const EASE_EXIT: Bezier = [0.45, 0, 0.55, 1];

/** `cubic-bezier(...)` for CSS, generated so the web cannot transcribe it wrongly. */
export function cssBezier(curve: Bezier): string {
  return `cubic-bezier(${curve.join(', ')})`;
}

// ── Timeline ────────────────────────────────────────────────────────────────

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
  /** The deliberate stillness. Nothing animates during this window. */
  readonly settle: Phase;
  readonly handoff: Phase;
};

export type LaunchVariant = 'full' | 'reduced';

/**
 * The full sequence.
 *
 * Phases overlap on purpose. The rake starts at 620ms while the last plane is still
 * arriving (its window runs to 840ms), so the light appears to catch the mark as it
 * finishes folding rather than waiting politely for it. The wordmark begins before the
 * rake finishes for the same reason.
 *
 * `settle` is the phase most likely to look like padding and is the one that matters
 * most: the brief for this asked for the logo to be "crisp and completely stable
 * before transitioning". 320ms of genuine stillness is what separates a brand reveal
 * from an animation that happens to end.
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
 * Reduced motion: the destination, not the journey.
 *
 * Everything is already in its final state at t=0 — zero-duration phases mean the
 * interpolators return their end values immediately. What remains is a brief hold so
 * the brand still registers, then a plain cross-fade. Nothing translates, scales or
 * travels, and there is no rake.
 *
 * Not simply "skip the animation": a customer who asked their OS for less motion still
 * gets a branded launch, just a still one. Cutting straight to login would make the
 * setting feel like a downgrade rather than a preference.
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

/** When the hand-off begins — the earliest the auth screen may start emerging. */
export function handoffStartMs(variant: LaunchVariant): number {
  return launchTimeline(variant).handoff.start;
}

/** Number of planes in the mark. Three paths in `PulsePayMark`, so three. */
export const MARK_PLANE_COUNT = 3;

/**
 * The planes in reveal order, matching the paths in `PulsePayMark` / `Logo.tsx`.
 *
 * Named rather than indexed so the components cannot silently reorder them — the
 * depth read depends entirely on `bowl` landing first.
 */
export const MARK_PLANES = ['bowl', 'face', 'descender'] as const;
export type MarkPlane = (typeof MARK_PLANES)[number];

/** Start time for plane `index`, given the timeline's stagger. */
export function planeStartMs(variant: LaunchVariant, index: number): number {
  const { start, stagger } = launchTimeline(variant).planes;
  return start + index * stagger;
}

// ── Geometry ────────────────────────────────────────────────────────────────

/**
 * Mark size during the reveal, in px.
 *
 * Larger than any in-app usage (`Logo` tops out at 48 for `size="lg"`) because this is
 * the one moment the mark is the entire screen's subject.
 */
export const LAUNCH_MARK_SIZE = 56;

/**
 * Mark size the hand-off eases toward — `Logo size="md"`, what `login.tsx` renders.
 *
 * The reveal ends by scaling to the size the logo will be on the screen underneath, so
 * the two read as the same object rather than a big logo being replaced by a small one.
 * Derived from this pair rather than a hardcoded scale factor, so changing either size
 * keeps the hand-off correct.
 */
export const LAUNCH_MARK_HANDOFF_SIZE = 36;

/** Scale the lock-up animates to during hand-off. */
export function handoffScale(): number {
  return LAUNCH_MARK_HANDOFF_SIZE / LAUNCH_MARK_SIZE;
}

/**
 * True letter-spacing of the wordmark, from `Logo.tsx` / `PulsePayLockup`.
 *
 * The wordmark animates from `WORDMARK_TRACKING_FROM` to this. Contracting INTO the
 * brand's real tracking is the whole point — it arrives at the logo rather than at an
 * arbitrary value that happens to look animated.
 */
export const WORDMARK_TRACKING_TO = -0.5;
export const WORDMARK_TRACKING_FROM = 2.4;

/** How many light motes drift in the field. Six is enough to feel alive, not busy. */
export const FIELD_MOTE_COUNT = 6;

// ── Progress ────────────────────────────────────────────────────────────────

/**
 * Linear 0→1 progress of `phase` at `elapsed`, clamped at both ends.
 *
 * Clamping is what lets a component read any phase at any time without guarding: before
 * the window it is 0, after it is 1. A zero-duration phase returns 1 immediately, which
 * is exactly how the reduced-motion timeline collapses to its final state.
 */
export function phaseProgress(phase: Phase | null, elapsed: number): number {
  if (!phase) return 0;
  if (phase.duration <= 0) return elapsed >= phase.start ? 1 : 0;
  if (elapsed <= phase.start) return 0;
  if (elapsed >= phase.start + phase.duration) return 1;
  return (elapsed - phase.start) / phase.duration;
}

// ── Hand-off ────────────────────────────────────────────────────────────────

/**
 * How long the reveal will wait for the session check before giving up on it.
 *
 * The hand-off normally waits for auth to resolve, so the customer never sees a
 * spinner. But `isLoading` in `AuthContext` is gated on a real `GET /api/auth/me`
 * round trip, and on bad signal that can hang far longer than any animation should.
 * Holding a brand animation hostage to a network request would turn a premium launch
 * into the slowest part of the app.
 *
 * So this is a ceiling, not a target: past it the reveal hands off regardless and lets
 * the app show its own state. Four seconds is long enough that a normal restore always
 * wins the race, short enough that a dead network is not a trap.
 */
export const LAUNCH_AUTH_WAIT_CEILING_MS = 4000;

export type HandoffInput = {
  readonly variant: LaunchVariant;
  /** Milliseconds since the reveal's first committed frame. */
  readonly elapsedMs: number;
  /** Has the cold-start session check finished (`!isLoading`)? */
  readonly authResolved: boolean;
};

/**
 * Should the reveal begin dissolving into the app?
 *
 * Two conditions, and the ceiling as a release valve:
 *
 *   - the sequence has reached its hand-off phase, so the brand moment is complete and
 *     the mark has had its still beat; and
 *   - the session check has finished, so whatever is revealed underneath is the real
 *     destination rather than a loading state.
 *
 * Waiting on the second is what removes the old flicker chain entirely — today a cold
 * launch shows native splash, then a bare coloured View, then possibly a lock spinner,
 * then another spinner on `index.tsx`, then login. Covering all of it with one
 * deliberate animation means the customer sees one thing.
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

/** Which timeline to run. Kept as a function so callers read intent, not a ternary. */
export function variantFor(input: { reduceMotion: boolean }): LaunchVariant {
  return input.reduceMotion ? 'reduced' : 'full';
}

// ── Surface ─────────────────────────────────────────────────────────────────

/**
 * The launch canvas colours.
 *
 * These MUST equal the native splash `backgroundColor` in `app.json` and
 * `--background` in `src/index.css`, or the hand-off from the OS splash to the reveal
 * shows a step change — the exact flash this feature exists to remove. Exported so
 * both platforms and the tests read one value instead of three copies agreeing by
 * luck.
 */
export const LAUNCH_SURFACE = {
  light: '#FDFCFC',
  dark: '#000000',
} as const;

/** Brand coral, identical in both schemes — see `constants/colors.ts`. */
export const LAUNCH_BRAND = {
  primary: '#D86552',
  deepLight: '#D0472F',
  deepDark: '#D34E36',
} as const;
