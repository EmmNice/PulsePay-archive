/**
 * Brand marks for PulsePay's two assistant surfaces.
 *
 * Both were stock lucide glyphs before: a headset for support and a brain for
 * Fin, plus sparkles scattered around wherever "AI" was implied. A headset is a
 * call centre, a brain is a biology diagram, and sparkles are the visual cliché
 * every product shipped the year generative models arrived. None of them says
 * "regulated bank".
 *
 * These are geometric marks built from the same language as PulsePayMark — the
 * pulse waveform and the rounded container — so the assistants read as parts of
 * PulsePay rather than bolted-on robots. No faces, no antennae, no speech bubbles
 * with dots, no sparkles.
 *
 *   PulseAssistMark — a support conversation: two offset rounded strokes forming
 *                     an exchange, crossed by the pulse line. It is the shape of
 *                     a dialogue, not of a chatbot.
 *   FinMark         — financial intelligence: an ascending bar trio with the
 *                     pulse line threading through it. Analysis of money over
 *                     time, which is exactly what Fin does.
 *
 * Both take `currentColor` so they inherit the surface they sit on, and both
 * accept a size in the same way as the lucide icons they replace, so swapping
 * them in needed no layout changes.
 */

interface MarkProps {
  /** Pixel size for width and height. Matches lucide's default of 24. */
  size?: number;
  className?: string;
  /**
   * Decorative by default: these sit beside a visible text label everywhere they
   * are used, and a screen reader announcing "PulseAssist icon, PulseAssist" is
   * noise. Pass a title only where the mark stands alone.
   */
  title?: string;
  strokeWidth?: number;
}

export function PulseAssistMark({
  size = 24,
  className,
  title,
  strokeWidth = 1.75,
}: MarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {title ? <title>{title}</title> : null}
      {/*
        Two open brackets facing each other: the customer's side and ours. Left
        stroke sits lower, right stroke higher, so the pair reads as turn-taking
        rather than as a symmetrical logo.
      */}
      <path d="M9.5 5.5H6.25A2.25 2.25 0 0 0 4 7.75v5.5a2.25 2.25 0 0 0 2.25 2.25H7.5v3l3.25-3" />
      <path d="M14.5 18.5h3.25A2.25 2.25 0 0 0 20 16.25v-5.5a2.25 2.25 0 0 0-2.25-2.25H16.5v-3l-3.25 3" />
      {/* The pulse: the same three-beat rhythm as the PulsePay mark. */}
      <path d="M8.75 12h1.75l1.25-2.25L13.75 14l1-2h1.75" opacity="0.9" />
    </svg>
  );
}

/**
 * Below this pixel size the ascending bars are dropped — see FIN_MARK_GEOMETRY.
 *
 * Not a second logo. At tab size the bars are 2 units wide on a 24 grid, so they land on
 * under two device pixels and read as a smudge in the corner rather than as data. A mark
 * that sheds detail as it shrinks is ordinary practice; one that keeps illegible detail is
 * just blurry.
 */
export const DETAIL_MIN_SIZE = 28;

/**
 * The Fin mark's geometry, as data.
 *
 * Mirrored in artifacts/pulsepay-mobile/components/brand/FinMark.tsx, which React Native
 * cannot import from here. `finMarkGeometry.test.ts` on the mobile side compares the two
 * by value, so a divergence fails a test rather than shipping two different Fins.
 */
export const FIN_MARK_GEOMETRY = {
  containerFill: { x: 1.6, y: 1.6, size: 20.8, rx: 6.2 },
  containerLine: { x: 2.7, y: 2.7, size: 18.6, rx: 5.6, strokeWidth: 1.9 },
  stem: "M6.9 6.0h2.7v12.0H6.9z",
  armTop: "M9.6 6.0h6.8l-2.5 2.8H9.6z",
  armMid: "M9.6 10.8h4.6l-2.4 2.7H9.6z",
  bars: [
    { x: 15.0, y: 14.4, width: 2.1, height: 3.7, rx: 0.6 },
    { x: 17.9, y: 11.9, width: 2.1, height: 6.2, rx: 0.6 },
  ],
} as const;

/**
 * Fin's mark: a rounded container holding an F and a rising chart.
 *
 * ## Why this replaced the previous stroke drawing
 *
 * It used to be an outlined rounded square with three tick columns and a pulse line. That
 * was fine at 28px in a page header, which was the only place it appeared. Fin now owns a
 * tab, so the mark has to hold together at 22px — and rasterised at 22px, the three
 * columns merged into one grey smudge.
 *
 * Three candidates were drawn, rasterised at true size and magnified to see what a phone
 * actually draws. The container won on legibility, and it also reads as a *logo* rather
 * than as another utility icon, which is the point: Fin is a product, not a menu entry.
 *
 * `line` and `fill` are the outline/solid pair platform tab bars already use. Both draw
 * the same F from the same numbers, so the two states cannot drift into two logos.
 */
export function FinMark({
  /**
   * The rendered pixel size.
   *
   * This governs the `width`/`height` attributes AND whether the ascending bars are drawn,
   * so a caller that sizes the mark with a Tailwind class must pass a matching `size` — an
   * `h-5 w-5` with the default `size` of 24 would draw bars at 20px, which is precisely the
   * illegible case DETAIL_MIN_SIZE exists to avoid. `finMarkSizing.test.ts` checks the call
   * sites agree.
   */
  size = 24,
  className,
  title,
  variant = "line",
  /**
   * The colour the knocked-out F takes in the `fill` state — whatever the mark sits on.
   * Defaults to the page background token rather than white, because "white" is wrong on
   * every dark surface and this is the one prop that can render the mark illegible.
   */
  knockout = "hsl(var(--background))",
}: MarkProps & { variant?: "line" | "fill"; knockout?: string }) {
  const g = FIN_MARK_GEOMETRY;
  const solid = variant === "fill";
  const withBars = size >= DETAIL_MIN_SIZE;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {title ? <title>{title}</title> : null}
      {solid ? (
        <rect
          x={g.containerFill.x}
          y={g.containerFill.y}
          width={g.containerFill.size}
          height={g.containerFill.size}
          rx={g.containerFill.rx}
          fill="currentColor"
        />
      ) : (
        <rect
          x={g.containerLine.x}
          y={g.containerLine.y}
          width={g.containerLine.size}
          height={g.containerLine.size}
          rx={g.containerLine.rx}
          fill="none"
          stroke="currentColor"
          strokeWidth={g.containerLine.strokeWidth}
        />
      )}
      <g fill={solid ? knockout : "currentColor"}>
        <path d={g.stem} />
        <path d={g.armTop} />
        <path d={g.armMid} />
        {withBars
          ? g.bars.map((b, i) => (
              <rect key={i} x={b.x} y={b.y} width={b.width} height={b.height} rx={b.rx} />
            ))
          : null}
      </g>
    </svg>
  );
}


/* -------------------------------------------------------------------------- */
/* Tab-bar wrappers                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Fin's tab icon.
 *
 * The bottom bar renders `<tab.icon className="h-5 w-5" />` and can pass nothing else, so
 * the two states are two components rather than a prop. Both hard-code `size={20}` to match
 * the `h-5 w-5` the bar applies, which is what keeps the bars from being drawn at a size
 * they cannot survive.
 */
export function FinTabMark({ className }: { className?: string }) {
  return <FinMark className={className} size={20} variant="line" />;
}

/** The selected state — the solid pair of FinTabMark. See NavItem.activeIcon. */
export function FinTabMarkActive({ className }: { className?: string }) {
  return <FinMark className={className} size={20} variant="fill" />;
}
