import Svg, { Path } from 'react-native-svg';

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
 * If the web mark's path data ever changes, this is the single file to update.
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
    <Svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      <Path
        d="M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z"
        fill={color}
        fillOpacity={opacity}
      />
      <Path
        d="M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z"
        fill={color}
        fillOpacity={opacity}
      />
      <Path d="M12 47.2 L32 27.2 V43.8 L12 63.8 Z" fill={color} fillOpacity={opacity} />
    </Svg>
  );
}
