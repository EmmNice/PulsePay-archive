import React from 'react';
import Svg, { Path, Rect, G } from 'react-native-svg';
import { FIN_MARK_GEOMETRY, DETAIL_MIN_SIZE } from '@/lib/finMark';

export interface FinMarkProps {
  size?: number;
  color: string;
  knockout?: string;
  variant?: 'line' | 'fill';
}

export function FinMark({
  size = 24,
  color,
  knockout = '#FFFFFF',
  variant = 'line',
}: FinMarkProps) {
  const g = FIN_MARK_GEOMETRY;
  const solid = variant === 'fill';
  const glyph = solid ? knockout : color;
  const withBars = size >= DETAIL_MIN_SIZE;

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      {solid ? (
        <Rect
          x={g.containerFill.x}
          y={g.containerFill.y}
          width={g.containerFill.size}
          height={g.containerFill.size}
          rx={g.containerFill.rx}
          fill={color}
        />
      ) : (
        <Rect
          x={g.containerLine.x}
          y={g.containerLine.y}
          width={g.containerLine.size}
          height={g.containerLine.size}
          rx={g.containerLine.rx}
          fill="none"
          stroke={color}
          strokeWidth={g.containerLine.strokeWidth}
        />
      )}
      <G fill={glyph}>
        <Path d={g.stem} />
        <Path d={g.armTop} />
        <Path d={g.armMid} />
        {withBars
          ? g.bars.map((b, i) => (
              <Rect key={i} x={b.x} y={b.y} width={b.width} height={b.height} rx={b.rx} />
            ))
          : null}
      </G>
    </Svg>
  );
}
