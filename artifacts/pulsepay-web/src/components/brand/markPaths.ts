/**
 * The PulsePay mark's geometry, as data — web copy.
 *
 * ## Why this is separate from the mobile copy
 *
 * `pulsepay-mobile/lib/brandMark.ts` holds the identical coordinates. Two files, deliberately:
 * there is no shared package between the two apps, and inventing one for three path strings would
 * mean a new workspace entry, a build step and a version to keep in step, all to avoid duplicating
 * about 300 characters.
 *
 * The duplication is made safe by assertion rather than by architecture:
 * `src/__tests__/brandMarkParity.test.ts` reads both files and fails if a coordinate differs. So
 * the drift the mobile file's own docblock used to admit to — "kept in sync manually" — is now
 * something CI notices instead of something a designer notices on a customer's receipt.
 *
 * ## Why the paths left `PulsePayMark.tsx`
 *
 * The printable receipt (`features/receipts/receiptDocument.ts`) builds a document as an HTML
 * STRING, so it cannot render a React component. It needs `<svg>` markup. The choice was a fourth
 * hand-copy of the coordinates or this file.
 */

/**
 * The three faces of the mark, in draw order, on a `0 0 64 64` viewBox.
 *
 * Order matters: they overlap, and the fold in the bowl of the P only reads correctly with the
 * brighter left plane painted over the deeper right one.
 *
 * `face` selects the gradient stop pair in the full-colour variant. Swapping them moves the
 * implied light source, which is the kind of change that looks like a rendering bug rather than an
 * edit.
 */
export const PULSEPAY_MARK_PATHS = [
  {
    /*
      The bowl of the P: a pointed apex rising from centre, folding over to the right with a
      rounded outer shoulder and returning inward — the "folded ribbon" read of the mark.
    */
    d: "M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z",
    face: "right",
  },
  {
    /* Left face of the arch — the brighter plane. */
    d: "M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z",
    face: "left",
  },
  {
    /* The descender: a parallelogram sweeping down-left, giving the P its stem. */
    d: "M12 47.2 L32 27.2 V43.8 L12 63.8 Z",
    face: "left",
  },
] as const satisfies ReadonlyArray<{ d: string; face: "left" | "right" }>;

/** The viewBox every renderer must use, so the mark cannot be stretched off 1:1. */
export const PULSEPAY_MARK_VIEWBOX = "0 0 64 64";

/**
 * The mark as standalone inline `<svg>` markup, for the printable receipt.
 *
 * One flat colour rather than the two-stop gradient `PulsePayMark` uses on screen. The receipt
 * document is built as a string with no access to the CSS custom properties those gradients read
 * (`hsl(var(--primary))` resolves against a theme scope that does not exist inside a print
 * iframe), so a token-driven gradient there would render black or transparent. The document already
 * hardcodes its palette in `BRAND` for exactly this reason.
 *
 * `aria-hidden` and `focusable="false"` because it is decoration: a screen reader announcing the
 * logo between the amount and the reference is noise, and `focusable` keeps old engines from
 * putting an `<svg>` in the tab order.
 *
 * No `xmlns`. An HTML parser puts `<svg>` in the SVG namespace by itself, so the attribute is
 * unnecessary here, and leaving it out keeps the "document references nothing remote" property
 * checkable with a plain search for a URL.
 */
export function pulsePayMarkSvg({ size, color }: { size: number; color: string }): string {
  const paths = PULSEPAY_MARK_PATHS.map(
    (p) => '<path d="' + p.d + '" fill="' + color + '" />',
  ).join("");

  return (
    '<svg width="' +
    size +
    '" height="' +
    size +
    '" viewBox="' +
    PULSEPAY_MARK_VIEWBOX +
    '" fill="none" aria-hidden="true" focusable="false">' +
    paths +
    "</svg>"
  );
}
