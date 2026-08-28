import React from 'react';
import Svg, { Path, Rect, G } from 'react-native-svg';
import { FIN_MARK_GEOMETRY, DETAIL_MIN_SIZE } from '@/lib/finMark';

/**
 * The Fin mark — a rounded container holding an F and a rising chart.
 *
 * ## Why a container mark and not a bare glyph
 *
 * Fin now owns a tab, so the mark has to hold together at 22 pixels beside four Feather
 * icons. Three candidates were drawn, rasterised at 22px and 16px, and magnified to see
 * what a phone actually draws:
 *
 *   • A bare F with three ascending bars — the bars are 2 units wide on a 24 grid, so at
 *     22px they land on 1.8 device pixels and merged into one grey smudge. The F lost its
 *     lower arm entirely.
 *   • An F with a rising line instead of bars — the line read as a squiggle rather than a
 *     chart, and at 16px it read as a scratch.
 *   • This one. The silhouette is a single large simple shape, so it stays crisp, and the
 *     F inside stayed legible at 22px where both alternatives did not.
 *
 * The container is also what makes it read as a LOGO rather than as one more utility icon,
 * which is the point: Fin is a product, not a menu entry.
 *
 * ## Two states, one geometry
 *
 * `line` (inactive) and `fill` (active) are the outline/solid pair the platform tab bars
 * already use, so the swap on selection is the convention rather than an invention. Both
 * draw the same F from the same numbers in `@/lib/finMark`, so the two states cannot drift
 * into two different logos.
 */

export interface FinMarkProps {
  /** Width and height in pixels, sized the same way as the Feather icons beside it. */
  size?: number;
  /** The tint. In a tab bar this is the active/inactive colour the navigator supplies. */
  color: string;
  /**
   * What the knocked-out F is filled with in the `fill` state — i.e. the colour of whatever
   * the mark is sitting on.
   *
   * Defaults to white because that is right on the coral fill in a light theme, but callers
   * on a dark surface must pass their background: this is the one prop that can render the
   * mark unreadable.
   */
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
  // In `fill` the F is cut out of the coral block; in `line` it is drawn in the tint.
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
