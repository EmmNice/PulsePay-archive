import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useColors } from '@/hooks/useColors';

const BAR_HEIGHT = 3;
const SEGMENT_SHARE = 0.35;
const SWEEP_MS = 1100;

/**
 * A thin line that sweeps across the top of the screen while something is loading (signing in,
 * checking a passcode, reconnecting), so the screen is never silent. Renders nothing when idle.
 */
export function TopLoadingBar({ visible, testID = 'top-loading-bar' }: { visible: boolean; testID?: string }) {
  const colors = useColors();
  // A top-edge overlay with nothing below it, so only the top inset applies.
  const { top: topInset } = useSafeAreaInsets();
  const [width, setWidth] = useState(0);
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!visible || width === 0) return;
    progress.setValue(0);
    const loop = Animated.loop(
      Animated.timing(progress, {
        toValue: 1,
        duration: SWEEP_MS,
        easing: Easing.inOut(Easing.quad),
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [visible, width, progress]);

  if (!visible) return null;

  const segment = Math.max(1, width * SEGMENT_SHARE);
  const translateX = progress.interpolate({ inputRange: [0, 1], outputRange: [-segment, width] });

  return (
    <View
      pointerEvents="none"
      style={[styles.track, { top: topInset }]}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      accessibilityRole="progressbar"
      accessibilityLabel="Loading"
      testID={testID}
    >
      <Animated.View
        style={[styles.segment, { width: segment, backgroundColor: colors.primaryFill, transform: [{ translateX }] }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  track: { position: 'absolute', left: 0, right: 0, height: BAR_HEIGHT, overflow: 'hidden', zIndex: 1000, elevation: 1000 },
  segment: { height: BAR_HEIGHT, borderRadius: BAR_HEIGHT },
});
