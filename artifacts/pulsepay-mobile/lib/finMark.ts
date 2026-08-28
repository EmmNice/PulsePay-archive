/**
 * Fin's mark, as data.
 *
 * ## Why the numbers live apart from the component
 *
 * `components/brand/FinMark.tsx` imports `react-native-svg`, and importing that into Node
 * fails outright — the package ships React Native sources. So a test that imported the
 * component to check its geometry could not run at all, which is very likely why the
 * `mark-geometry.test.ts` referenced in AnimatedPulsePayMark.tsx's docblock was never
 * actually written.
 *
 * Keeping the coordinates in a plain module fixes that, and is the better shape regardless:
 * the geometry is a brand constant, and the component is one way of drawing it.
 *
 * ## Why it is duplicated on web
 *
 * The same numbers appear in artifacts/pulsepay-web/src/components/brand/AssistMark.tsx.
 * React Native cannot import the web component and there is no shared package for brand
 * assets, so the duplication is structural. `lib/__tests__/finMarkGeometry.test.ts`
 * compares the two by value — PulsePay has already shipped two different primary logos
 * once (mobile drew a lightning bolt, web drew a geometric P) and nobody noticed until a
 * customer used both surfaces.
 */

/**
 * Below this pixel size the ascending bars are not drawn.
 *
 * A decision, not an accident. The bars are ~2 units wide on a 24 grid, so at the tab
 * bar's 22px they land on under two device pixels: rasterised and magnified, they were a
 * grey smudge in the corner that read as dirt on the screen rather than as data. A mark
 * that sheds detail as it shrinks is ordinary practice; one that keeps illegible detail is
 * just blurry.
 */
export const DETAIL_MIN_SIZE = 28;

export const FIN_MARK_GEOMETRY = {
  /** Solid container, used by the `fill` (active) state. */
  containerFill: { x: 1.6, y: 1.6, size: 20.8, rx: 6.2 },
  /**
   * Inset container, used by the `line` (inactive) state.
   *
   * Inset because a stroke is painted centred on the path, so half of it sits outside —
   * at the same coordinates as the filled version it would be clipped by the viewBox.
   */
  containerLine: { x: 2.7, y: 2.7, size: 18.6, rx: 5.6, strokeWidth: 1.9 },
  /** The F: a stem and two arms swept right, echoing the folds in the PulsePay mark. */
  stem: 'M6.9 6.0h2.7v12.0H6.9z',
  armTop: 'M9.6 6.0h6.8l-2.5 2.8H9.6z',
  armMid: 'M9.6 10.8h4.6l-2.4 2.7H9.6z',
  /** Two ascending bars on one baseline: money measured over time. */
  bars: [
    { x: 15.0, y: 14.4, width: 2.1, height: 3.7, rx: 0.6 },
    { x: 17.9, y: 11.9, width: 2.1, height: 6.2, rx: 0.6 },
  ],
} as const;
