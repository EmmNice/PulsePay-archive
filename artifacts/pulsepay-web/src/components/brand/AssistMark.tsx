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

export function FinMark({ size = 24, className, title, strokeWidth = 1.75 }: MarkProps) {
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
      {/* Rounded container, shared with the PulsePay mark's silhouette. */}
      <rect x="3.25" y="3.25" width="17.5" height="17.5" rx="5" />
      {/* Three ascending columns: money measured over time. */}
      <path d="M8 15.5v-2.25" />
      <path d="M12 15.5v-4.5" />
      <path d="M16 15.5V8.5" />
      {/* The pulse line rising through the columns, tying it to the brand. */}
      <path d="M7 11.25 10.5 8.75l3 2.25L17.25 6.5" opacity="0.9" />
    </svg>
  );
}
