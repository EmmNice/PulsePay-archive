import React from 'react';
import Svg, { Path } from 'react-native-svg';

/**
 * The PulsePay Support mark — the mobile twin of the web `PulseAssistMark`.
 *
 * ## Why mobile needed one at all
 *
 * The assistant's message bubbles carried `Feather name="message-circle"` — a stock speech
 * bubble, the same glyph a hundred other apps use for a chatbot. Web had already replaced that
 * with a drawn mark whose docblock explains it deliberately avoids the headset/brain/sparkles
 * clichés and "is the shape of a dialogue, not of a chatbot". Mobile kept the cliché, so the
 * same assistant looked like a branded product on one platform and a generic bot on the other.
 *
 * ## Same geometry as web, on purpose
 *
 * The paths are copied from `pulsepay-web/src/components/brand/AssistMark.tsx` rather than
 * redrawn: two open brackets facing each other — the customer's side and ours, left stroke
 * lower and right stroke higher so the pair reads as turn-taking — plus the three-beat pulse
 * that echoes the PulsePay mark.
 *
 * Copied because there is no shared component package between the two clients (see the note on
 * `lib/changeRequestLogic.ts`). Two hand-drawn marks would drift into two different logos, so
 * the numbers are identical and the parity is asserted in `lib/__tests__/assistMark.test.ts`.
 */

export interface AssistMarkProps {
  /** Width and height in pixels. Sized like the Feather icons it sits beside. */
  size?: number;
  /** The tint. Stroke only — this mark has no fill. */
  color: string;
  /**
   * Stroke weight on the 24-unit grid. The default matches web; the bubble avatar renders at
   * 12px, where a heavier stroke keeps the brackets from disappearing.
   */
  strokeWidth?: number;
}

export function AssistMark({ size = 24, color, strokeWidth = 1.75 }: AssistMarkProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      {/* The customer's side — sits lower. */}
      <Path
        d="M9.5 5.5H6.25A2.25 2.25 0 0 0 4 7.75v5.5a2.25 2.25 0 0 0 2.25 2.25H7.5v3l3.25-3"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Ours — sits higher, so the pair reads as turn-taking. */}
      <Path
        d="M14.5 18.5h3.25A2.25 2.25 0 0 0 20 16.25v-5.5a2.25 2.25 0 0 0-2.25-2.25H16.5v-3l-3.25 3"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* The pulse: the same three-beat rhythm as the PulsePay mark. */}
      <Path
        d="M8.75 12h1.75l1.25-2.25L13.75 14l1-2h1.75"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity={0.9}
      />
    </Svg>
  );
}
