import React from 'react';
import Animated, { interpolate, useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { View } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { MARK_PLANES } from '@/lib/launchSequence';

const PLANES = {
  bowl: {
    d: 'M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z',
    tone: 'deep' as const,
    origin: { x: 32, y: 5.5 },
  },
  face: {
    d: 'M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z',
    tone: 'bright' as const,
    origin: { x: 32, y: 5.5 },
  },
  descender: {
    d: 'M12 47.2 L32 27.2 V43.8 L12 63.8 Z',
    tone: 'bright' as const,
    origin: { x: 32, y: 27.2 },
  },
} as const;

const VIEWBOX = 64;

type PlaneName = keyof typeof PLANES;

function Plane({
  name,
  size,
  bright,
  deep,
  progress,
}: {
  name: PlaneName;
  size: number;
  bright: string;
  deep: string;
  progress: SharedValue<number>;
}) {
  const plane = PLANES[name];
  const scale = size / VIEWBOX;

  const originX = (plane.origin.x - VIEWBOX / 2) * scale;
  const originY = (plane.origin.y - VIEWBOX / 2) * scale;

  const style = useAnimatedStyle(() => {
    const p = progress.value;
    return {
      opacity: interpolate(p, [0, 0.45, 1], [0, 0.9, 1]),
      transform: [
        { translateX: originX },
        { translateY: originY },
        { perspective: 600 },
        { rotateY: `${interpolate(p, [0, 1], [-14, 0])}deg` },
        { rotate: `${interpolate(p, [0, 1], [plane.tone === 'deep' ? 2.5 : -2.5, 0])}deg` },
        { scale: interpolate(p, [0, 1], [0.86, 1]) },
        { translateX: -originX },
        { translateY: -originY },
      ],
    };
  });

  return (
    <Animated.View style={[{ position: 'absolute', width: size, height: size }, style]}>
      <Svg width={size} height={size} viewBox={`0 0 ${VIEWBOX} ${VIEWBOX}`} fill="none">
        <Path d={plane.d} fill={plane.tone === 'deep' ? deep : bright} />
      </Svg>
    </Animated.View>
  );
}

export function AnimatedPulsePayMark({
  size,
  bright,
  deep,
  planeProgress,
}: {
  size: number;
  bright: string;
  deep: string;
  planeProgress: readonly SharedValue<number>[];
}) {
  return (
    <View style={{ width: size, height: size }}>
      {}
      {MARK_PLANES.map((name, i) =>
        planeProgress[i] ? (
          <Plane
            key={name}
            name={name}
            size={size}
            bright={bright}
            deep={deep}
            progress={planeProgress[i]}
          />
        ) : null,
      )}
    </View>
  );
}

export const MARK_PATH_DATA = {
  bowl: PLANES.bowl.d,
  face: PLANES.face.d,
  descender: PLANES.descender.d,
} as const;
