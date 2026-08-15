/**
 * PulsePay symbol — the geometric "P".
 *
 * SINGLE SOURCE OF TRUTH for the brand mark. Do not hand-draw the logo anywhere
 * else; import this.
 *
 * ## The mark is coral, and it is coral BY TOKEN
 *
 * This file used to hardcode a blue gradient (#2E82FF → #0052FF → #0B3AC4) while
 * the entire product around it was coral. The result was a blue symbol sitting
 * next to a coral "Pay" in the same lock-up, on every marketing and auth page —
 * the logo was the single most visible thing in the app and the only thing still
 * on the old identity.
 *
 * It is now derived from `--primary`, so the mark cannot drift from the brand
 * again: rebasing the brand colour moves the logo with it, in every theme scope,
 * with no asset to re-export. Two stops are kept so the fold still reads as two
 * planes — they are the same hue at different lightness, taken from the token.
 *
 * Brand rules encoded here:
 *   - `variant` selects between the OFFICIAL variants only: full-colour coral,
 *     solid white for dark and coral backgrounds, and solid mono.
 *   - Aspect ratio is locked 1:1 via the viewBox; `size` scales both axes, so the
 *     mark cannot be stretched.
 *   - No effects, outlines or rotation are applied.
 *
 * Minimum digital size is 100px for the full lock-up (symbol + wordmark). The
 * bare symbol is legible far smaller, which is why nav/card usages pass the
 * symbol alone rather than shrinking the lock-up.
 */

export type MarkVariant = "colour" | "white" | "mono";

export function PulsePayMark({
  size = 36,
  variant = "colour",
  className = "",
  title,
}: {
  size?: number;
  variant?: MarkVariant;
  className?: string;
  /** Accessible name. Omit for decorative use (watermarks), where it is hidden. */
  title?: string;
}) {
  // Unique ids so multiple marks on one page cannot collide on gradient ids.
  const uid = `pp-${variant}-${size}`;
  const decorative = !title;

  const faceLeft = variant === "colour" ? `url(#${uid}-l)` : "currentColor";
  const faceRight = variant === "colour" ? `url(#${uid}-r)` : "currentColor";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      role={decorative ? "presentation" : "img"}
      aria-hidden={decorative || undefined}
      aria-label={title}
      style={
        variant === "white"
          ? { color: "#FFFFFF" }
          : variant === "mono"
            ? { color: "currentColor" }
            : undefined
      }
    >
      {title && <title>{title}</title>}
      {variant === "colour" && (
        <defs>
          {/*
            Coral, from the token. `hsl(var(--primary))` resolves against whatever
            theme scope the mark is rendered in, so the logo is correct in light,
            dark and (deliberately) the admin console's indigo without this file
            knowing any of those values.

            The lighter stop is a fixed +10% lightness on the SAME hue and
            saturation rather than a second hardcoded colour, which is what keeps
            the fold reading as one material catching light from one direction.
          */}
          <linearGradient id={`${uid}-l`} x1="8" y1="6" x2="34" y2="58" gradientUnits="userSpaceOnUse">
            <stop stopColor="hsl(var(--primary-mark-light))" />
            <stop offset="1" stopColor="hsl(var(--primary))" />
          </linearGradient>
          <linearGradient id={`${uid}-r`} x1="52" y1="8" x2="34" y2="56" gradientUnits="userSpaceOnUse">
            <stop stopColor="hsl(var(--primary))" />
            <stop offset="1" stopColor="hsl(var(--primary-mark-deep))" />
          </linearGradient>
        </defs>
      )}

      {/*
        The bowl of the P: a pointed apex rising from centre, folding over to the
        right with a rounded outer shoulder and returning inward — the "folded
        ribbon" read of the reference mark. Right-hand faces are the deeper coral.
      */}
      <path
        d="M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z"
        fill={faceRight}
      />
      {/* Left face of the arch — the brighter plane. */}
      <path
        d="M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z"
        fill={faceLeft}
      />
      {/* The descender: a parallelogram sweeping down-left, giving the P its stem. */}
      <path d="M12 47.2 L32 27.2 V43.8 L12 63.8 Z" fill={faceLeft} />
    </svg>
  );
}

/**
 * Full lock-up: symbol + wordmark.
 *
 * ## "PulsePay" is one word and both halves must always be visible
 *
 * The wordmark is two-tone — "Pulse" in ink, "Pay" in coral — which is the whole
 * risk: any surface that happens to be coral makes "Pay" vanish into it, leaving
 * a logo that reads "Pulse". The tones below are therefore chosen per BACKGROUND,
 * not per theme, and `onPrimary` exists specifically so a lock-up placed on a
 * coral fill goes solid white rather than losing half the name.
 *
 *   auto / onLight → ink + coral   (on canvas, cards, white)
 *   onDark         → white + white (on ink chrome, dark mode surfaces)
 *   onPrimary      → white + white (on a coral fill — NEVER coral-on-coral)
 *
 * `tone="auto"` resolves to the light treatment because every surface in the
 * product except the hero and the cards is a light warm tint. If you are placing
 * this on anything coral or dark, say so explicitly.
 */
export function PulsePayLockup({
  size = 32,
  tone = "auto",
  className = "",
}: {
  size?: number;
  tone?: "auto" | "onDark" | "onLight" | "onPrimary";
  className?: string;
}) {
  const onSolid = tone === "onDark" || tone === "onPrimary";
  const variant: MarkVariant = onSolid ? "white" : "colour";
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <PulsePayMark size={size} variant={variant} title="PulsePay" />
      {/*
        `whitespace-nowrap` is load-bearing, not cosmetic: at 320px with a long
        page title beside it the wordmark could wrap between "Pulse" and "Pay",
        which reads as two words or clips the second one entirely.
      */}
      <span
        className={`whitespace-nowrap text-xl font-bold tracking-tight ${
          onSolid ? "text-white" : "text-foreground"
        }`}
      >
        Pulse<span className={onSolid ? "text-white" : "text-primary"}>Pay</span>
      </span>
    </span>
  );
}
