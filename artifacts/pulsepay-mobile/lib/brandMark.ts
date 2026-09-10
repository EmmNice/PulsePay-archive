/**
 * The PulsePay mark's geometry, as data.
 *
 * ## Why this file exists
 *
 * The mark was needed in three different renderers and the path data was on its way to being
 * copied a third time:
 *
 *   - `components/PulsePayMark.tsx` draws it with `react-native-svg`, for anything on screen.
 *   - `lib/receipt.ts` builds a receipt as an HTML string, so it needs `<svg>` markup rather
 *     than React elements.
 *   - `components/CardItem.tsx` used to carry its own hand-ported copy, whose docblock admitted
 *     it was "kept in sync manually".
 *
 * Three copies of the same coordinates is three chances for the logo to be subtly wrong on one
 * surface, and the surface it would be wrong on is a receipt a customer forwards as proof of
 * payment. So the coordinates live here once, as strings, and every renderer reads them.
 *
 * ## Why the HTML receipt gets the real mark and not the word "PulsePay"
 *
 * The watermark on the shareable receipt was set in TYPE, and the comment justifying it said an
 * image "must render with no network, and a broken-image icon on a receipt somebody is presenting
 * as proof of payment is worse than no mark at all".
 *
 * That reasoning is sound and the conclusion drawn from it was wrong. It applies to an `<img>`
 * pointing at a URL. Inline `<svg>` has no src, fetches nothing and cannot 404 — the geometry is
 * in the document. So the receipt can carry the actual logo with exactly the offline guarantee
 * that argument was protecting. The deckle edge on the same document already makes this trade the
 * other way, drawing itself with a gradient rather than shipping a PNG.
 */

/**
 * The three faces of the mark, in draw order, on a `0 0 64 64` viewBox.
 *
 * Order matters. They overlap, and the fold in the bowl of the P only reads correctly with the
 * brighter left plane painted over the deeper right one.
 *
 * `face` exists for the web mark, which fills the two planes from different gradient stops so the
 * fold looks like one material catching light from one direction. Nothing in the mobile app reads
 * it — every mobile usage is a single colour — but it belongs with the coordinates rather than in a
 * parallel table on the other side of the monorepo, because "which face is this path" is a property
 * of the geometry and getting it wrong swaps the light source.
 */
export const PULSEPAY_MARK_PATHS = [
  {
    /* The bowl of the P: apex rising from centre, folding right, returning inward. */
    d: 'M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z',
    face: 'right',
  },
  {
    /* Left face of the arch — the brighter plane. */
    d: 'M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z',
    face: 'left',
  },
  {
    /* The descender, giving the P its stem. */
    d: 'M12 47.2 L32 27.2 V43.8 L12 63.8 Z',
    face: 'left',
  },
] as const satisfies ReadonlyArray<{ d: string; face: 'left' | 'right' }>;

/** The viewBox every renderer must use, so the mark cannot be stretched. */
export const PULSEPAY_MARK_VIEWBOX = '0 0 64 64';

/**
 * The mark as standalone inline `<svg>` markup, for the HTML/PDF receipt.
 *
 * One flat colour rather than the two-stop gradient the on-screen mark uses. A watermark sits at
 * around 5% opacity, where the difference between two nearly identical corals is invisible and
 * the gradient is just two more ids that could collide with something else in the document.
 *
 * `aria-hidden` and `focusable="false"`: it is decoration, and a screen reader announcing the
 * logo between the amount and the reference is noise. `focusable="false"` specifically because
 * old Trident/Edge put `<svg>` in the tab order otherwise, and print-to-PDF pipelines have been
 * known to inherit that behaviour.
 *
 * ## NO `xmlns`, deliberately
 *
 * The usual `xmlns="http://www.w3.org/2000/svg"` is omitted, and its absence is load-bearing in
 * two ways.
 *
 * It is genuinely unnecessary: an HTML parser puts `<svg>` into the SVG namespace on its own, and
 * both `expo-print` backends parse this document as HTML (WKWebView on iOS, WebView on Android).
 * The attribute is only required for a standalone `.svg` file or XHTML, and this string is neither.
 *
 * And `receipt.test.ts` asserts the whole document matches no `https?://` — the guarantee that a
 * receipt renders with nothing to fetch. An `xmlns` URL is a namespace identifier rather than a
 * network reference, so it would not actually break that guarantee, but it would put a URL in the
 * document and force that test to be loosened into something that no longer says what it means.
 * A strict invariant with one honest exception is worth less than a strict invariant. It is cheaper
 * to leave out an attribute nothing needs.
 *
 * This is not a theoretical concern: adding it is what turned that test red the first time.
 *
 * No `escapeHtml` on `color` — every caller passes a constant from `BRAND`. Kept as a parameter
 * rather than baked in because the letterhead wants the mark in ink and the watermark wants it in
 * coral, and a second function differing by one attribute is worse than an argument.
 */
export function pulsePayMarkSvg({
  size,
  color,
}: {
  size: number;
  color: string;
}): string {
  const paths = PULSEPAY_MARK_PATHS.map(
    (p) => '<path d="' + p.d + '" fill="' + color + '" />',
  ).join('');

  return (
    '<svg width="' +
    size +
    '" height="' +
    size +
    '" viewBox="' +
    PULSEPAY_MARK_VIEWBOX +
    '" fill="none" aria-hidden="true" focusable="false">' +
    paths +
    '</svg>'
  );
}
