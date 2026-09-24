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

export function LaunchEmergence({
  children,
  style,
  delayMs = 0,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  delayMs?: number;
}) {
  const progress: SharedValue<number> = useSharedValue(0);

  useEffect(() => {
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
