import { PULSEPAY_MARK_PATHS, PULSEPAY_MARK_VIEWBOX } from "./markPaths";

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
  title?: string;
}) {
  const uid = `pp-${variant}-${size}`;
  const decorative = !title;

  const faceLeft = variant === "colour" ? `url(#${uid}-l)` : "currentColor";
  const faceRight = variant === "colour" ? `url(#${uid}-r)` : "currentColor";

  return (
    <svg
      width={size}
      height={size}
      viewBox={PULSEPAY_MARK_VIEWBOX}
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
          {}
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

      {}
      {PULSEPAY_MARK_PATHS.map((p) => (
        <path key={p.d} d={p.d} fill={p.face === "right" ? faceRight : faceLeft} />
      ))}
    </svg>
  );
}

export function PulsePayLockup({
  size = 32,
  tone = "auto",
  className = "",
}: {
  size?: number;
  /** `onBrand`: on a coral surface with ink text (the marketing hero) — white mark, ink wordmark. */
  tone?: "auto" | "onDark" | "onLight" | "onPrimary" | "onBrand";
  className?: string;
}) {
  const onSolid = tone === "onDark" || tone === "onPrimary";
  const variant: MarkVariant = onSolid || tone === "onBrand" ? "white" : "colour";
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <PulsePayMark size={size} variant={variant} title="PulsePay" />
      {}
      <span
        className={`whitespace-nowrap text-xl font-bold tracking-tight ${
          onSolid ? "text-white" : "text-foreground"
        }`}
      >
        Pulse<span className={onSolid ? "text-white" : tone === "onBrand" ? "text-foreground" : "text-primary"}>Pay</span>
      </span>
    </span>
  );
}
