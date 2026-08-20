/**
 * Launch sequence timings — re-exported from the shared workspace package.
 *
 * The implementation lives in `@workspace/launch-sequence` because the web app builds
 * its pre-React CSS reveal from the same constants, and two copies of a brand moment
 * drift exactly the way the logo itself once drifted. See that module's header.
 *
 * Re-exported through `@/lib/launchSequence` so screens keep a single, local import
 * path — the convention `lib/kycTier2.ts` and `lib/dateInput.ts` already use. It also
 * puts the pure logic somewhere the test suite can reach: only `lib/` modules are
 * unit-testable here, because the Vitest transform cannot load React Native source.
 */
export {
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
  type Bezier,
  type HandoffInput,
  type LaunchTimeline,
  type LaunchVariant,
  type MarkPlane,
  type Phase,
  type StaggeredPhase,
} from '@workspace/launch-sequence';
