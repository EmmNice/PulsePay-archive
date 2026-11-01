interface MarkProps {
  size?: number;
  className?: string;
  title?: string;
  strokeWidth?: number;
}

/** The assistant's mark: the sparkles symbol customers recognise as AI across apps. */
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
      {}
      <path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.13a.5.5 0 0 1 .96 0l1.58 6.13a2 2 0 0 0 1.44 1.44l6.13 1.58a.5.5 0 0 1 0 .96l-6.13 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.13a.5.5 0 0 1-.96 0z" />
      <path d="M20 3v4M18 5h4" />
      {}
      <path d="M4 17v2M3 18h2" opacity="0.9" />
    </svg>
  );
}

export const DETAIL_MIN_SIZE = 28;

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

export function FinMark({
  size = 24,
  className,
  title,
  variant = "line",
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

export function FinTabMark({ className }: { className?: string }) {
  return <FinMark className={className} size={20} variant="line" />;
}

export function FinTabMarkActive({ className }: { className?: string }) {
  return <FinMark className={className} size={20} variant="fill" />;
}
