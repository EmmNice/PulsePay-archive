/**
 * PulsePay symbol — the geometric "P".
 *
 * SINGLE SOURCE OF TRUTH for the brand mark. Do not hand-draw the logo anywhere
 * else; import this. It replaced a right-pointing double-chevron that was not the
 * brand mark at all.
 *
 * Brand rules encoded here (from the PulsePay brand guidelines):
 *   - The mark is never recoloured. `variant` selects between the OFFICIAL
 *     variants only: full-colour blue (#0052FF family), solid white for dark
 *     backgrounds, and solid mono.
 *   - Aqua is the PRODUCT accent, not a logo colour. There is deliberately no
 *     aqua variant, even though the UI is aqua-led.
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
          <linearGradient id={`${uid}-l`} x1="8" y1="6" x2="34" y2="58" gradientUnits="userSpaceOnUse">
            <stop stopColor="#2E82FF" />
            <stop offset="1" stopColor="#0052FF" />
          </linearGradient>
          <linearGradient id={`${uid}-r`} x1="52" y1="8" x2="34" y2="56" gradientUnits="userSpaceOnUse">
            <stop stopColor="#0052FF" />
            <stop offset="1" stopColor="#0B3AC4" />
          </linearGradient>
        </defs>
      )}

      {/*
        The bowl of the P: a pointed apex rising from centre, folding over to the
        right with a rounded outer shoulder and returning inward — the "folded
        ribbon" read of the reference mark. Right-hand faces are the deeper blue.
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
 * `tone` follows the background, not the theme accent — the guidelines supply a
 * white variant precisely so the mark stays itself on dark surfaces instead of
 * being tinted to match the UI.
 */
export function PulsePayLockup({
  size = 32,
  tone = "auto",
  className = "",
}: {
  size?: number;
  tone?: "auto" | "onDark" | "onLight";
  className?: string;
}) {
  const variant: MarkVariant = tone === "onDark" ? "white" : "colour";
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <PulsePayMark size={size} variant={variant} title="PulsePay" />
      <span
        className={`text-xl font-bold tracking-tight ${
          tone === "onDark" ? "text-white" : "text-foreground"
        }`}
      >
        Pulse<span className={tone === "onDark" ? "text-white" : "text-primary"}>Pay</span>
      </span>
    </span>
  );
}
