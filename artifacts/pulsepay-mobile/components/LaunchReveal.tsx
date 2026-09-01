import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  Easing,
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

import { AnimatedPulsePayMark } from '@/components/brand/AnimatedPulsePayMark';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import {
  EASE_ENTRANCE,
  EASE_EXIT,
  EASE_GLIDE,
  FIELD_MOTE_COUNT,
  LAUNCH_MARK_SIZE,
  WORDMARK_TRACKING_TO,
  handoffScale,
  launchTimeline,
  planeStartMs,
  shouldHandOff,
  variantFor,
  type LaunchVariant,
} from '@/lib/launchSequence';

/**
 * The PulsePay launch reveal — "Aperture".
 *
 * ## What this replaces
 *
 * A cold launch used to show, in order: the native splash, then a bare coloured `View`
 * while `DeviceIntegrityGate` resolved, then possibly `AppLockGate`'s spinner, then a
 * SECOND spinner on `app/index.tsx`, then the login screen. Five visual states, three
 * of them indistinguishable from a stall, before the customer saw anything branded.
 *
 * One deliberate sequence now covers that entire window. The reveal's background is the
 * same colour as the native splash, so the hand-off from the OS is invisible, and it
 * holds until the session check has actually finished — so what emerges underneath is
 * the real destination rather than another loading state.
 *
 * ## Why it is mounted in `_layout.tsx` and not on a screen
 *
 * `app/index.tsx` is the obvious place and it is wrong: it `<Redirect>`s, which unmounts
 * it, which would tear the overlay off mid-cross-fade. Mounted as a sibling above
 * `AppLockGate` it survives the redirect, so the auth screen genuinely emerges from
 * underneath rather than being cut to.
 *
 * It also sits ABOVE the lock gate's overlays (zIndex 1000) on purpose. A signed-in
 * cold start fails closed and locks, so the lock screen mounts while this is still
 * playing — which is what we want. The reveal covers the lock's own `checking` spinner
 * and cross-fades straight to "PulsePay is locked", instead of the customer watching a
 * spinner appear between two branded screens.
 *
 * ## Performance
 *
 * Every animated property here is a transform or an opacity, driven by shared values on
 * the UI thread. Specifically avoided:
 *
 *   - animating SVG attributes (a node re-render per frame; see AnimatedPulsePayMark)
 *   - `expo-blur` (a genuine cost on mid-range Android, for an effect that reads as
 *     noise at this scale — layered gradients give the same depth for a fraction)
 *   - animating `letterSpacing` on the wordmark, which forces a text re-measure every
 *     frame. The two halves of the name translate together instead, which is the same
 *     typographic gesture done with a matrix
 *   - per-mote timelines; the six motes interpolate off the one `field` clock
 *
 * Nothing is fetched and no new asset is bundled. The whole thing is vector and
 * gradient. The native splash is held until the first frame is committed, so there is
 * no gap to flash through — see `onFirstFrame`.
 */

type Props = {
  /** Called once the reveal has finished, so the root layout can stop rendering it. */
  onFinished?: () => void;
};

/** Deterministic mote layout. Not random — random particles are the cheap look. */
const MOTES = Array.from({ length: FIELD_MOTE_COUNT }, (_, i) => {
  // Golden-angle placement so six points never read as a grid or a ring.
  const angle = i * 137.508 * (Math.PI / 180);
  const radius = 0.28 + (i % 3) * 0.17;
  return {
    x: Math.cos(angle) * radius,
    y: Math.sin(angle) * radius * 0.8,
    size: 2 + (i % 3),
    /** Each mote drifts a different distance, which is where the parallax comes from. */
    drift: 10 + (i % 4) * 7,
  };
});

export function LaunchReveal({ onFinished }: Props) {
  const colors = useColors();
  const { isLoading } = useAuth();
  const { width, height } = useWindowDimensions();

  const [variant, setVariant] = useState<LaunchVariant | null>(null);
  const [done, setDone] = useState(false);

  /*
   * Reduced motion is resolved BEFORE the first frame, so the timeline never changes
   * mid-flight. `isReduceMotionEnabled` is async, and starting the full sequence and
   * then swapping to the still one would be worse than either on its own.
   */
  useEffect(() => {
    let cancelled = false;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((reduce) => {
        if (!cancelled) setVariant(variantFor({ reduceMotion: reduce }));
      })
      .catch(() => {
        // The query failing is not a reason to deny someone the launch experience.
        if (!cancelled) setVariant('full');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleFinished = useCallback(() => {
    setDone(true);
    onFinished?.();
  }, [onFinished]);

  if (done || variant === null) return null;
  return (
    <Sequence
      variant={variant}
      authResolved={!isLoading}
      width={width}
      height={height}
      colors={colors}
      onFinished={handleFinished}
    />
  );
}

/**
 * The animation proper, mounted only once the variant is known.
 *
 * Split out so every shared value is created with the final timeline already decided —
 * hooks cannot be conditional, and restarting the sequence because the variant arrived
 * a frame late would be visible.
 */
function Sequence({
  variant,
  authResolved,
  width,
  height,
  colors,
  onFinished,
}: {
  variant: LaunchVariant;
  authResolved: boolean;
  width: number;
  height: number;
  colors: ReturnType<typeof useColors>;
  onFinished: () => void;
}) {
  const timeline = useMemo(() => launchTimeline(variant), [variant]);
  const reduced = variant === 'reduced';

  // ── Shared values ─────────────────────────────────────────────────────────
  const field = useSharedValue(0);
  const rake = useSharedValue(0);
  const wordmark = useSharedValue(0);
  const exit = useSharedValue(0);
  /** One per plane, so each carries its own stagger. */
  const planeA = useSharedValue(0);
  const planeB = useSharedValue(0);
  const planeC = useSharedValue(0);
  const planes = useMemo(
    () => [planeA, planeB, planeC] as readonly SharedValue<number>[],
    [planeA, planeB, planeC],
  );

  const startedAt = useRef<number | null>(null);
  const handedOff = useRef(false);

  /*
   * Hold the native splash until our first frame is on screen, then hide it.
   *
   * This is the whole trick behind there being no flash. `_layout.tsx` used to hide the
   * splash as soon as FONTS resolved, which is well before anything meaningful renders,
   * leaving a bare background colour visible in between. Hiding it from here means the
   * splash is only ever replaced by a frame that already has content on it.
   *
   * `onLayout` rather than an effect: an effect runs after commit but can still precede
   * the frame actually being presented on Android.
   */
  const onFirstFrame = useCallback(() => {
    if (startedAt.current !== null) return;
    startedAt.current = Date.now();
    SplashScreen.hideAsync().catch(() => {
      // Already hidden, or the module is unavailable. Nothing to recover from.
    });

    if (reduced) {
      // Everything is already at its final value; there is nothing to run.
      field.value = 1;
      wordmark.value = 1;
      planes.forEach((p) => {
        p.value = 1;
      });
      return;
    }

    const enter = { easing: Easing.bezier(...EASE_ENTRANCE) };
    field.value = withTiming(1, { duration: timeline.field.duration, ...enter });

    /*
     * Delays are relative to the first frame, and each phase's `start` is absolute on
     * the timeline — so the delay IS the start. Expressing it that way (rather than
     * chaining `withSequence`) keeps every phase independent, which is what allows them
     * to overlap: the rake begins while the last plane is still arriving.
     */
    planes.forEach((plane, i) => {
      plane.value = withDelay(
        planeStartMs(variant, i),
        withTiming(1, { duration: timeline.planes.duration, ...enter }),
      );
    });
    if (timeline.rake) {
      rake.value = withDelay(
        timeline.rake.start,
        withTiming(1, { duration: timeline.rake.duration, easing: Easing.bezier(...EASE_GLIDE) }),
      );
    }
    wordmark.value = withDelay(
      timeline.wordmark.start,
      withTiming(1, { duration: timeline.wordmark.duration, ...enter }),
    );
  }, [field, planes, rake, wordmark, reduced, timeline, variant]);

  /*
   * The hand-off.
   *
   * A poll rather than a timeout, because the decision depends on `authResolved`, which
   * arrives on the network's schedule rather than the animation's. `shouldHandOff` owns
   * the rule — including the ceiling that stops a hung `/api/auth/me` from holding the
   * brand animation hostage — and is unit tested. This only asks it.
   */
  useEffect(() => {
    const tick = setInterval(() => {
      if (startedAt.current === null || handedOff.current) return;
      const elapsedMs = Date.now() - startedAt.current;
      if (!shouldHandOff({ variant, elapsedMs, authResolved })) return;

      handedOff.current = true;
      exit.value = withTiming(
        1,
        { duration: timeline.handoff.duration, easing: Easing.bezier(...EASE_EXIT) },
        (completed) => {
          'worklet';
          // The callback runs on the UI thread; hop back before touching React state.
          if (completed) runOnJS(onFinished)();
        },
      );
    }, 50);
    return () => clearInterval(tick);
  }, [variant, authResolved, exit, timeline.handoff.duration, onFinished]);

  /** Cancel everything if we unmount early, or the shared values keep ticking. */
  useEffect(
    () => () => {
      cancelAnimation(field);
      cancelAnimation(rake);
      cancelAnimation(wordmark);
      cancelAnimation(exit);
      cancelAnimation(planeA);
      cancelAnimation(planeB);
      cancelAnimation(planeC);
    },
    [field, rake, wordmark, exit, planeA, planeB, planeC],
  );

  // ── Styles ────────────────────────────────────────────────────────────────

  const bright = colors.primary;
  const deep = colors.primaryFill;

  const overlayStyle = useAnimatedStyle(() => ({
    opacity: interpolate(exit.value, [0, 1], [1, 0]),
  }));

  /**
   * The bloom: a wide, very soft coral field opening from centre.
   *
   * The gradient itself is static; only the layer scales. That is a transform, not a
   * re-render of a gradient every frame.
   */
  const bloomStyle = useAnimatedStyle(() => ({
    opacity: field.value * interpolate(exit.value, [0, 1], [1, 0]),
    transform: [{ scale: interpolate(field.value, [0, 1], [0.7, 1]) }],
  }));

  /** Two veils drifting opposite ways at different rates — the parallax depth. */
  const veilFarStyle = useAnimatedStyle(() => ({
    opacity: interpolate(field.value, [0, 1], [0, 0.55]),
    transform: [{ translateY: interpolate(field.value, [0, 1], [26, 0]) }],
  }));
  const veilNearStyle = useAnimatedStyle(() => ({
    opacity: interpolate(field.value, [0, 1], [0, 0.4]),
    transform: [{ translateY: interpolate(field.value, [0, 1], [-34, 0]) }],
  }));

  /**
   * The lock-up holds dead still through `settle`, then eases toward the size the login
   * screen's own logo will be, so the two read as one object being set down rather than
   * a big logo swapped for a small one.
   */
  /*
   * Computed HERE, on the JS thread, and captured by the worklet below as a plain number.
   *
   * This line is load-bearing and the reason is not obvious, so: it used to read
   * `interpolate(exit.value, [0, 1], [1, handoffScale()])` — calling `handoffScale()`
   * from INSIDE the worklet. That crashed the app on launch, hard, on every Android
   * release build.
   *
   * `react-native-worklets/plugin` workletizes the inline arrow passed to
   * `useAnimatedStyle`, but it cannot workletize a function IMPORTED from another module,
   * and `handoffScale` (in @workspace/launch-sequence) has no `'worklet'` directive — it
   * cannot have one, because that package is shared with the web app. So it stayed an
   * ordinary JS function captured in the worklet's closure, and an ordinary function
   * cannot be cloned into the UI runtime; it arrives as a non-callable stub.
   *
   * The failure is invisible in development and fatal in release. In `__DEV__` Reanimated
   * checks and throws a readable ReanimatedError. In a release Hermes build that check is
   * stripped, so the UI runtime simply invokes something that is not callable and aborts
   * the process — SIGABRT on the UI thread, which surfaces as Android's "PulsePay keeps
   * stopping" with no JS stack, no ErrorBoundary and no crash report.
   *
   * It also could not be caught by anything downstream. `useAnimatedStyle` runs its
   * worklet once on the JS runtime when the hook is called (where `handoffScale` is a
   * real function and returns 36/56, so nothing looks wrong), then re-runs it on the UI
   * thread at the FIRST FRAME COMMIT — before `onLayout`, before any `useEffect`, and
   * therefore before the launch breadcrumb or any network call could record that the app
   * had even started.
   *
   * The value was never the problem. The call was. Hoisting it makes the worklet capture
   * a number, which serialises to the UI runtime the same way `LAUNCH_MARK_SIZE` does in
   * `rakeStyle` below — the pattern every other worklet in this file already followed.
   *
   * `lib/__tests__/workletSafety.test.ts` now fails the build if any worklet in this app
   * calls an imported function again.
   */
  const handoffTo = handoffScale();

  const lockupStyle = useAnimatedStyle(() => ({
    transform: [
      { scale: interpolate(exit.value, [0, 1], [1, handoffTo]) },
      // A few pixels up as it goes, toward where the auth header sits.
      { translateY: interpolate(exit.value, [0, 1], [0, -18]) },
    ],
  }));

  /**
   * The wordmark: the two halves of the name arrive from opposite sides and meet.
   *
   * This is the letter-spacing gesture done with transforms. Animating `letterSpacing`
   * itself would re-measure the text on every frame, which is exactly the kind of cost
   * that shows up as jank on a mid-range Android device — and "PulsePay" is one word
   * whose two tones already give a natural seam to close.
   */
  const wordmarkWrapStyle = useAnimatedStyle(() => ({
    opacity: wordmark.value,
    transform: [{ translateY: interpolate(wordmark.value, [0, 1], [10, 0]) }],
  }));
  const pulseStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: interpolate(wordmark.value, [0, 1], [-7, 0]) }],
  }));
  const payStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: interpolate(wordmark.value, [0, 1], [7, 0]) }],
  }));

  /**
   * The specular rake: one narrow highlight crossing the mark, once.
   *
   * Clipped to the mark's box, entering and leaving fully off both edges. Opacity peaks
   * mid-travel so there is never a hard edge at the boundary — that peak-in-the-middle
   * shape is what makes it read as light moving over a surface rather than a white bar
   * sliding past.
   */
  const rakeStyle = useAnimatedStyle(() => {
    const travel = LAUNCH_MARK_SIZE * 1.6;
    return {
      opacity: interpolate(rake.value, [0, 0.25, 0.5, 0.75, 1], [0, 0.5, 0.72, 0.5, 0]),
      transform: [
        { translateX: interpolate(rake.value, [0, 1], [-travel, travel]) },
        { rotate: '18deg' },
      ],
    };
  });

  return (
    <Animated.View
      style={[styles.overlay, { backgroundColor: colors.background }, overlayStyle]}
      onLayout={onFirstFrame}
      /*
       * Never intercept touches. The app is mounting underneath, and a press landing on
       * this overlay instead of the login form would be a worse bug than the flash this
       * replaces.
       */
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {/* ── The field ─────────────────────────────────────────────────────── */}
      <Animated.View style={[StyleSheet.absoluteFillObject, veilFarStyle]}>
        <LinearGradient
          colors={[`${bright}00`, `${bright}12`, `${bright}00`]}
          start={{ x: 0.1, y: 0 }}
          end={{ x: 0.9, y: 1 }}
          style={StyleSheet.absoluteFillObject}
        />
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFillObject, veilNearStyle]}>
        <LinearGradient
          colors={[`${deep}00`, `${deep}0E`, `${deep}00`]}
          start={{ x: 0.9, y: 0.1 }}
          end={{ x: 0.2, y: 1 }}
          style={StyleSheet.absoluteFillObject}
        />
      </Animated.View>

      {/* The bloom, sized off the viewport so it fills any device. */}
      <Animated.View
        style={[
          styles.bloom,
          { width: width * 1.6, height: width * 1.6, borderRadius: width * 0.8 },
          bloomStyle,
        ]}
      >
        <LinearGradient
          colors={[`${bright}22`, `${bright}0A`, `${bright}00`]}
          style={{ flex: 1, borderRadius: width * 0.8 }}
        />
      </Animated.View>

      {/* Motes — one shared clock, six deterministic drifts. */}
      {!reduced &&
        MOTES.map((mote, i) => (
          <Mote
            key={i}
            mote={mote}
            field={field}
            exit={exit}
            colour={bright}
            left={width / 2 + mote.x * width * 0.62}
            top={height / 2 + mote.y * height * 0.42}
          />
        ))}

      {/* ── The lock-up ───────────────────────────────────────────────────── */}
      <Animated.View style={[styles.lockup, lockupStyle]}>
        <View style={styles.markBox}>
          <AnimatedPulsePayMark
            size={LAUNCH_MARK_SIZE}
            bright={bright}
            deep={deep}
            planeProgress={planes}
          />
          {!reduced && (
            <View style={styles.rakeClip} pointerEvents="none">
              <Animated.View style={[styles.rakeBar, rakeStyle]}>
                <LinearGradient
                  colors={['#FFFFFF00', '#FFFFFFB0', '#FFFFFF00']}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 1, y: 0 }}
                  style={{ flex: 1 }}
                />
              </Animated.View>
            </View>
          )}
        </View>

        <Animated.View style={[styles.wordmarkRow, wordmarkWrapStyle]}>
          <Animated.Text
            style={[styles.wordmark, { color: colors.foreground }, pulseStyle]}
            numberOfLines={1}
          >
            Pulse
          </Animated.Text>
          <Animated.Text style={[styles.wordmark, { color: bright }, payStyle]} numberOfLines={1}>
            Pay
          </Animated.Text>
        </Animated.View>
      </Animated.View>
    </Animated.View>
  );
}

/**
 * One light mote.
 *
 * Derived entirely from the shared `field` clock, so it has no timeline of its own: six
 * motes cost six interpolations per frame rather than six animations. They are
 * deliberately near-invisible — if you can clearly pick one out, it is too strong.
 */
function Mote({
  mote,
  field,
  exit,
  colour,
  left,
  top,
}: {
  mote: (typeof MOTES)[number];
  field: SharedValue<number>;
  exit: SharedValue<number>;
  colour: string;
  left: number;
  top: number;
}) {
  const style = useAnimatedStyle(() => ({
    opacity:
      interpolate(field.value, [0, 0.5, 1], [0, 0.35, 0.22]) *
      interpolate(exit.value, [0, 1], [1, 0]),
    transform: [
      { translateY: interpolate(field.value, [0, 1], [mote.drift, 0]) },
      { scale: interpolate(field.value, [0, 1], [0.6, 1]) },
    ],
  }));

  return (
    <Animated.View
      style={[
        {
          position: 'absolute',
          left,
          top,
          width: mote.size,
          height: mote.size,
          borderRadius: mote.size,
          backgroundColor: colour,
        },
        style,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    /*
     * Above AppLockGate's overlays (zIndex 1000) so the reveal covers the lock's
     * `checking` spinner and cross-fades straight into the lock screen on a signed-in
     * cold start. `elevation` too, because on Android zIndex alone does not order
     * siblings reliably.
     */
    zIndex: 2000,
    elevation: 2000,
  },
  bloom: {
    position: 'absolute',
    alignSelf: 'center',
  },
  lockup: {
    alignItems: 'center',
    gap: 18,
  },
  markBox: {
    width: LAUNCH_MARK_SIZE,
    height: LAUNCH_MARK_SIZE,
  },
  rakeClip: {
    ...StyleSheet.absoluteFillObject,
    overflow: 'hidden',
  },
  rakeBar: {
    position: 'absolute',
    top: -LAUNCH_MARK_SIZE * 0.5,
    width: LAUNCH_MARK_SIZE * 0.42,
    height: LAUNCH_MARK_SIZE * 2,
  },
  wordmarkRow: {
    flexDirection: 'row',
  },
  wordmark: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 30,
    letterSpacing: WORDMARK_TRACKING_TO,
  },
});
