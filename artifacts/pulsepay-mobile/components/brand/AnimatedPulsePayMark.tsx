import React from 'react';
import Animated, { interpolate, useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { View } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { MARK_PLANES } from '@/lib/launchSequence';

/**
 * The PulsePay mark, assembled plane by plane.
 *
 * ## Why this duplicates the paths from `Logo.tsx`
 *
 * `Logo.tsx` renders the mark as a single `<Svg>` with three `<Path>` children, which
 * is right for every static usage and cannot be animated per-plane: `react-native-svg`
 * attributes are not animatable through Reanimated on the New Architecture without
 * `createAnimatedComponent` on each path, and animating SVG attributes is markedly
 * more expensive than animating a view transform — on the UI thread it means a
 * re-render of the SVG node rather than a matrix update on an existing layer.
 *
 * So each plane is its own absolutely-positioned `<Svg>` inside an `Animated.View`,
 * and the animation drives the VIEW's transform and opacity. Three layers, three
 * matrix updates per frame, no SVG re-rendering at all. That is what makes this hold
 * 60fps on a mid-range Android device.
 *
 * The path data is byte-identical to `Logo.tsx` and to the web's
 * `components/brand/PulsePayMark.tsx`. That duplication is already structural and
 * already documented in both — React Native cannot import the web component, and
 * there is no shared package for vector geometry. `mark-geometry.test.ts` asserts the
 * three files still agree, so this copy cannot silently drift.
 *
 * ## The ordering
 *
 * `MARK_PLANES` is `['bowl', 'face', 'descender']` and the stagger follows it, so the
 * shadowed plane lands before the lit one. That establishes the fold before the light
 * arrives, and the mark reads as one object catching light from one direction. Lit
 * face first reads as two flat shapes stacking, which is the cheap version.
 */

/**
 * Geometry shared with `Logo.tsx` and the web mark. Do not edit one copy.
 *
 * Each plane also carries the origin it folds from, expressed as a transform origin in
 * viewBox units. A plane that scales from the centre of its own bounding box looks like
 * a shape popping; scaling from the fold line looks like material unfolding.
 */
const PLANES = {
  // Bowl of the P, folding right — the deeper plane. Folds from the apex.
  bowl: {
    d: 'M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z',
    tone: 'deep' as const,
    // The apex, where the two faces meet.
    origin: { x: 32, y: 5.5 },
  },
  // Left face of the arch — the brighter plane. Also folds from the apex.
  face: {
    d: 'M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z',
    tone: 'bright' as const,
    origin: { x: 32, y: 5.5 },
  },
  // The descender, giving the P its stem. Drops from where it meets the arch.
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
  /** 0 → 1 for THIS plane, already staggered and eased by the parent. */
  progress: SharedValue<number>;
}) {
  const plane = PLANES[name];
  const scale = size / VIEWBOX;

  /*
   * Offset of the fold origin from the layer's centre, in real pixels. Reanimated has
   * no transform-origin, so the standard translate → transform → translate-back
   * sandwich does the job; computing it here keeps the worklet to arithmetic.
   */
  const originX = (plane.origin.x - VIEWBOX / 2) * scale;
  const originY = (plane.origin.y - VIEWBOX / 2) * scale;

  const style = useAnimatedStyle(() => {
    const p = progress.value;
    return {
      opacity: interpolate(p, [0, 0.45, 1], [0, 0.9, 1]),
      transform: [
        // Move the fold origin to the centre…
        { translateX: originX },
        { translateY: originY },
        /*
         * …fold. The plane arrives from slightly behind and slightly under-scaled,
         * with a small rotation that reads as a hinge rather than a spin — 4 degrees,
         * not 40. `perspective` first so `rotateY` has depth instead of squashing.
         */
        { perspective: 600 },
        { rotateY: `${interpolate(p, [0, 1], [-14, 0])}deg` },
        { rotate: `${interpolate(p, [0, 1], [plane.tone === 'deep' ? 2.5 : -2.5, 0])}deg` },
        { scale: interpolate(p, [0, 1], [0.86, 1]) },
        // …and back.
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
  /** One shared value per plane, in `MARK_PLANES` order. */
  planeProgress: readonly SharedValue<number>[];
}) {
  return (
    <View style={{ width: size, height: size }}>
      {/*
        Planes without a shared value are SKIPPED rather than rendered.

        `planeProgress` is indexed positionally against `MARK_PLANES`, and the two agree
        today (three each). If a fourth plane were ever added to `MARK_PLANES` without a
        fourth shared value being created in `LaunchReveal`, `planeProgress[i]` would be
        `undefined` and `progress.value` inside `Plane`'s worklet would read a property of
        undefined ON THE UI THREAD — which does not throw a catchable error, it aborts the
        process. That is precisely how the launch crash fixed in this commit behaved.

        A missing plane is a visual defect. A dead process is not, so the arity mismatch
        degrades to the former. `finMarkGeometry.test.ts` asserts the two stay in step.
      */}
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

/** Exported for the geometry test, which checks all three copies of the mark agree. */
export const MARK_PATH_DATA = {
  bowl: PLANES.bowl.d,
  face: PLANES.face.d,
  descender: PLANES.descender.d,
} as const;
