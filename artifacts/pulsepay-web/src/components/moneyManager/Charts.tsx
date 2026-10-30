import { formatNaira } from "@/lib/format";
import { bucketLabel } from "@/lib/moneyManager";

/**
 * Money Manager's charts, drawn as plain SVG. Kept off recharts on purpose: a second customer page
 * importing it splits recharts into its own shared chunk, which the bundle-separation test forbids
 * in the customer build.
 */

export const SEGMENT_COLORS = [
  "hsl(var(--chart-1))",
  "hsl(var(--chart-2))",
  "hsl(var(--chart-3))",
  "hsl(var(--chart-4))",
  "hsl(var(--chart-5))",
  "hsl(var(--muted-foreground))",
];

function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const base = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (value <= step * base) return step * base;
  return 10 * base;
}

function compact(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`;
  return String(Math.round(v));
}

/** Money in and out per day or month. Clicking a bar selects that day or month. */
export function FlowBars({
  points,
  selected,
  onSelect,
}: {
  points: ReadonlyArray<{ key: string; moneyIn: number; moneyOut: number }>;
  selected: string | null;
  onSelect: (key: string | null) => void;
}) {
  const W = 640;
  const H = 240;
  const axis = 44;
  const bottom = 24;
  const plotH = H - bottom - 8;
  const max = niceMax(Math.max(0, ...points.map((p) => Math.max(p.moneyIn, p.moneyOut))));
  const slot = points.length ? (W - axis) / points.length : 0;
  const bar = Math.max(2, Math.min(16, slot * 0.34));
  const every = Math.max(1, Math.ceil(points.length / 8));
  const y = (v: number) => 8 + plotH - (v / max) * plotH;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-64 w-full" role="img" aria-label="Money in and out" data-testid="mm-flow-bars">
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={axis} x2={W} y1={y(max * f)} y2={y(max * f)} stroke="hsl(var(--border))" />
          <text x={axis - 6} y={y(max * f) + 4} textAnchor="end" fontSize={11} fill="hsl(var(--muted-foreground))">{compact(max * f)}</text>
        </g>
      ))}
      {points.map((p, i) => {
        const x = axis + i * slot + slot / 2;
        const active = selected === p.key;
        return (
          <g key={p.key} opacity={selected && !active ? 0.35 : 1} onClick={() => onSelect(active ? null : p.key)} style={{ cursor: "pointer" }}>
            <title>{`${bucketLabel(p.key)}: in ${formatNaira(p.moneyIn)}, out ${formatNaira(p.moneyOut)}`}</title>
            <rect x={axis + i * slot} y={0} width={slot} height={H} fill={active ? "hsl(var(--muted))" : "transparent"} />
            <rect x={x - bar - 1} y={y(p.moneyIn)} width={bar} height={8 + plotH - y(p.moneyIn)} rx={2} fill="hsl(var(--money-in))" />
            <rect x={x + 1} y={y(p.moneyOut)} width={bar} height={8 + plotH - y(p.moneyOut)} rx={2} fill="hsl(var(--money-out))" />
            {i % every === 0 ? (
              <text x={x} y={H - 6} textAnchor="middle" fontSize={11} fill="hsl(var(--muted-foreground))">{bucketLabel(p.key)}</text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

/** Spending by category as a ring. Clicking a segment selects the category. */
export function CategoryRing({
  categories,
  selected,
  onSelect,
}: {
  categories: ReadonlyArray<{ key: string; label: string; total: number }>;
  selected: string | null;
  onSelect: (key: string | null) => void;
}) {
  const size = 176;
  const stroke = 24;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const total = categories.reduce((s, x) => s + x.total, 0);
  let offset = 0;
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="h-44 w-44 shrink-0 -rotate-90" role="img" aria-label="Spending by category">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="hsl(var(--muted))" strokeWidth={stroke} />
      {total > 0
        ? categories.map((cat, i) => {
            const length = (cat.total / total) * c;
            const el = (
              <circle
                key={cat.key}
                cx={size / 2}
                cy={size / 2}
                r={r}
                fill="none"
                stroke={SEGMENT_COLORS[i % SEGMENT_COLORS.length]}
                strokeWidth={selected === cat.key ? stroke + 4 : stroke}
                strokeDasharray={`${Math.max(0, length - 2)} ${c}`}
                strokeDashoffset={-offset}
                opacity={selected && selected !== cat.key ? 0.35 : 1}
                onClick={() => onSelect(selected === cat.key ? null : cat.key)}
                style={{ cursor: "pointer" }}
              >
                <title>{`${cat.label}: ${formatNaira(cat.total)}`}</title>
              </circle>
            );
            offset += length;
            return el;
          })
        : null}
    </svg>
  );
}
