import React, { useEffect } from 'react';
import Animated, {
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import type { StyleProp, ViewStyle } from 'react-native';

import { EASE_ENTRANCE, launchTimeline } from '@/lib/launchSequence';

/**
 * The other half of the launch hand-off: the screen that emerges.
 *
 * ## Why the auth screens need this at all
 *
 * `LaunchReveal` cross-fades out and its lock-up eases down to `Logo size="md"` — the
 * exact size the login screen renders its own logo at — so the mark appears to be set
 * down onto the screen rather than swapped for a smaller copy. But if the screen
 * underneath is completely static, the moment still reads as one layer being deleted to
 * expose another. The brief for this called that out specifically: the authentication
 * screen should feel like part of the same experience, not the thing that happens after
 * it.
 *
 * So the content rises the last few pixels and resolves as the brand layer lifts. The
 * two motions overlap, which is what makes it read as one continuous settling.
 *
 * ## Deliberately very small
 *
 * 12 pixels and an opacity ramp. Anything more and it becomes a second animation
 * competing with the reveal for attention, which is exactly the "overloaded with
 * effects" failure this was asked to avoid. It also runs on every mount of these
 * screens, including a plain navigation from Sign Up back to Log In, so it has to be
 * subtle enough to be unobjectionable when there was no reveal before it.
 *
 * Transform and opacity only, on the UI thread, one shared value. No layout is touched,
 * so it cannot reflow a form mid-entrance or fight the keyboard controller.
 */
export function LaunchEmergence({
  children,
  style,
  /**
   * Extra delay before this element starts, for staggering a header ahead of a form.
   * Keep it small — the whole gesture is shorter than half a second.
   */
  delayMs = 0,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  delayMs?: number;
}) {
  const progress: SharedValue<number> = useSharedValue(0);

  useEffect(() => {
    /*
     * Timed against the shared launch timeline rather than a magic number: the rise is
     * the reveal's hand-off duration plus a little, so it is still settling as the brand
     * layer finishes fading and the two overlap instead of queueing.
     */
    const { duration } = launchTimeline('full').handoff;
    progress.value = withDelay(
      delayMs,
      withTiming(1, { duration: duration + 140, easing: Easing.bezier(...EASE_ENTRANCE) }),
    );
  }, [progress, delayMs]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 1], [0, 1]),
    transform: [{ translateY: interpolate(progress.value, [0, 1], [12, 0]) }],
  }));

  return <Animated.View style={[style, animatedStyle]}>{children}</Animated.View>;
}
