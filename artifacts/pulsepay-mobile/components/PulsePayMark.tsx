import Svg, { Path } from 'react-native-svg';

import { PULSEPAY_MARK_PATHS, PULSEPAY_MARK_VIEWBOX } from '@/lib/brandMark';

/**
 * The PulsePay mark, in any single colour.
 *
 * ## Why it lives here now
 *
 * It was a private `PulsePayMarkWhite` inside `CardItem.tsx`, whose own docblock said: "the
 * same geometry as `PulsePayMark` on web, hand-ported because this package has no shared SVG
 * component between the two apps. Kept in sync manually." One hand-ported copy in one file was
 * tolerable; the moment the full receipt needed the mark in ink rather than white, the choice
 * was a second copy of the path data or a shared component. This is the shared component.
 *
 * The colour is a prop rather than baked in, which is the only change to the geometry's
 * contract. The card wants it white at low opacity as a watermark; the receipt letterhead
 * wants it in ink on white paper.
 *
 * ## The geometry moved out of this file
 *
 * The coordinates now live in `lib/brandMark.ts`, because the HTML/PDF receipt needs the same
 * mark as `<svg>` markup rather than as React elements and a third hand-copy of the path data
 * was the alternative. This component is still the only way to draw the mark in the app; it just
 * no longer OWNS the shape. If the web mark's path data changes, `lib/brandMark.ts` is the file
 * to update, and `lib/__tests__/brandMarkParity.test.ts` fails until the web copy matches.
 */
export function PulsePayMark({
  size = 22,
  color = '#FFFFFF',
  opacity = 1,
}: {
  size?: number;
  color?: string;
  opacity?: number;
}) {
  return (
    <Svg width={size} height={size} viewBox={PULSEPAY_MARK_VIEWBOX} fill="none">
      {/*
        One colour for all three faces. The web mark shades the left and right planes from
        different gradient stops; here the colour is the caller's single choice, because every
        mobile usage is either white-on-a-card or ink-on-paper.
      */}
      {PULSEPAY_MARK_PATHS.map((p) => (
        <Path key={p.d} d={p.d} fill={color} fillOpacity={opacity} />
      ))}
    </Svg>
  );
}
