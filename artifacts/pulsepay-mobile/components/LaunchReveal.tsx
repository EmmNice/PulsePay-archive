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

type Props = {
  onFinished?: () => void;
};

const MOTES = Array.from({ length: FIELD_MOTE_COUNT }, (_, i) => {
  const angle = i * 137.508 * (Math.PI / 180);
  const radius = 0.28 + (i % 3) * 0.17;
  return {
    x: Math.cos(angle) * radius,
    y: Math.sin(angle) * radius * 0.8,
    size: 2 + (i % 3),
    drift: 10 + (i % 4) * 7,
  };
});

export function LaunchReveal({ onFinished }: Props) {
  const colors = useColors();
  const { isLoading } = useAuth();
  const { width, height } = useWindowDimensions();

  const [variant, setVariant] = useState<LaunchVariant | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((reduce) => {
        if (!cancelled) setVariant(variantFor({ reduceMotion: reduce }));
      })
      .catch(() => {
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

  const field = useSharedValue(0);
  const rake = useSharedValue(0);
  const wordmark = useSharedValue(0);
  const exit = useSharedValue(0);
  const planeA = useSharedValue(0);
  const planeB = useSharedValue(0);
  const planeC = useSharedValue(0);
  const planes = useMemo(
    () => [planeA, planeB, planeC] as readonly SharedValue<number>[],
    [planeA, planeB, planeC],
  );

  const startedAt = useRef<number | null>(null);
  const handedOff = useRef(false);

  const onFirstFrame = useCallback(() => {
    if (startedAt.current !== null) return;
    startedAt.current = Date.now();
    SplashScreen.hideAsync().catch(() => {
    });

    if (reduced) {
      field.value = 1;
      wordmark.value = 1;
      planes.forEach((p) => {
        p.value = 1;
      });
      return;
    }

    const enter = { easing: Easing.bezier(...EASE_ENTRANCE) };
    field.value = withTiming(1, { duration: timeline.field.duration, ...enter });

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
          if (completed) runOnJS(onFinished)();
        },
      );
    }, 50);
    return () => clearInterval(tick);
  }, [variant, authResolved, exit, timeline.handoff.duration, onFinished]);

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

  const bright = colors.primary;
  const deep = colors.primaryFill;

  const overlayStyle = useAnimatedStyle(() => ({
    opacity: interpolate(exit.value, [0, 1], [1, 0]),
  }));

  const bloomStyle = useAnimatedStyle(() => ({
    opacity: field.value * interpolate(exit.value, [0, 1], [1, 0]),
    transform: [{ scale: interpolate(field.value, [0, 1], [0.7, 1]) }],
  }));

  const veilFarStyle = useAnimatedStyle(() => ({
    opacity: interpolate(field.value, [0, 1], [0, 0.55]),
    transform: [{ translateY: interpolate(field.value, [0, 1], [26, 0]) }],
  }));
  const veilNearStyle = useAnimatedStyle(() => ({
    opacity: interpolate(field.value, [0, 1], [0, 0.4]),
    transform: [{ translateY: interpolate(field.value, [0, 1], [-34, 0]) }],
  }));

  const handoffTo = handoffScale();

  const lockupStyle = useAnimatedStyle(() => ({
    transform: [
      { scale: interpolate(exit.value, [0, 1], [1, handoffTo]) },
      { translateY: interpolate(exit.value, [0, 1], [0, -18]) },
    ],
  }));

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
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {}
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

      {}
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

      {}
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

      {}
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
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 30,
    letterSpacing: WORDMARK_TRACKING_TO,
  },
});
