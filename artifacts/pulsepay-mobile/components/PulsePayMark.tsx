import Svg, { Path } from 'react-native-svg';

import { PULSEPAY_MARK_PATHS, PULSEPAY_MARK_VIEWBOX } from '@/lib/brandMark';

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
      {}
      {PULSEPAY_MARK_PATHS.map((p) => (
        <Path key={p.d} d={p.d} fill={color} fillOpacity={opacity} />
      ))}
    </Svg>
  );
}
