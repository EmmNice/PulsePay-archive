import React from 'react';
import Svg, { Circle, Defs, Ellipse, G, LinearGradient, Path, Rect, Stop } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';

/**
 * The scheduled-transfers illustration: a calendar block with depth, a marked payment day and a
 * clock badge. Drawn in the theme's own colours, so it follows light, graphite and violet.
 */
export function CalendarArt({ size = 168 }: { size?: number }) {
  const c = useColors();
  return (
    <Svg width={size} height={size} viewBox="0 0 200 200" accessibilityLabel="Calendar">
      <Defs>
        <LinearGradient id="cal-band" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={c.tile} />
          <Stop offset="1" stopColor={c.primaryFill} />
        </LinearGradient>
        <LinearGradient id="cal-page" x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor={c.background} />
          <Stop offset="1" stopColor={c.card} />
        </LinearGradient>
        <LinearGradient id="cal-clock" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={c.tile} />
          <Stop offset="1" stopColor={c.primaryFill} />
        </LinearGradient>
      </Defs>

      {/* Contact shadow */}
      <Ellipse cx="100" cy="182" rx="66" ry="7" fill={c.foreground} opacity={0.08} />

      <G transform="rotate(-6 100 100)">
        {/* Depth: the block's side, offset down and right */}
        <Rect x="40" y="44" width="124" height="126" rx="20" fill={c.primaryFill} opacity={0.35} />
        {/* Page */}
        <Rect x="32" y="36" width="124" height="126" rx="20" fill="url(#cal-page)" stroke={c.border} strokeWidth={1} />
        {/* Header band */}
        <Path d="M52 36h84a20 20 0 0 1 20 20v12H32V56a20 20 0 0 1 20-20z" fill="url(#cal-band)" />
        {/* Binder rings */}
        {[66, 122].map((x) => (
          <G key={x}>
            <Rect x={x - 5} y="24" width="10" height="26" rx="5" fill={c.tileInk} />
            <Rect x={x - 2} y="27" width="3" height="10" rx="1.5" fill={c.card} opacity={0.35} />
          </G>
        ))}
        {/* Day grid */}
        {[0, 1, 2, 3].map((row) =>
          [0, 1, 2, 3, 4].map((col) => {
            const x = 50 + col * 22;
            const y = 86 + row * 19;
            const marked = row === 1 && col === 3;
            return marked ? (
              <G key={`${row}-${col}`}>
                <Circle cx={x} cy={y} r="10" fill={c.primaryFill} />
                <Path d={`M${x - 4.5} ${y}l3 3 6-6.5`} stroke={c.primaryForeground} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" fill="none" />
              </G>
            ) : (
              <Rect key={`${row}-${col}`} x={x - 5} y={y - 3} width="10" height="6" rx="3" fill={c.mutedForeground} opacity={0.28} />
            );
          }),
        )}
      </G>

      {/* Clock badge */}
      <Circle cx="152" cy="150" r="27" fill={c.primaryFill} opacity={0.3} />
      <Circle cx="149" cy="147" r="27" fill="url(#cal-clock)" />
      <Circle cx="149" cy="147" r="19" fill={c.card} />
      <Path d="M149 136v11l7 5" stroke={c.tileInk} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </Svg>
  );
}
