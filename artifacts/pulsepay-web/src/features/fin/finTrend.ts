export type TrendTone = "warning" | "success" | "muted";

export interface PeriodComparison {
  previousPeriodOut?: number;
  changePercent: number;
  direction: "up" | "down" | "same" | string;
  hasPrevious?: boolean;
}

export function trendPresentation(comparison: PeriodComparison | undefined | null): {
  label: string;
  tone: TrendTone;
} {
  if (!comparison || comparison.hasPrevious === false) {
    return { label: "New", tone: "muted" };
  }
  if (comparison.direction === "same" || comparison.changePercent === 0) {
    return { label: comparison.hasPrevious ? "Flat" : "New", tone: "muted" };
  }
  if (comparison.direction === "up") {
    return { label: `↑ ${Math.abs(comparison.changePercent)}%`, tone: "warning" };
  }
  if (comparison.direction === "down") {
    return { label: `↓ ${Math.abs(comparison.changePercent)}%`, tone: "success" };
  }
  return { label: "New", tone: "muted" };
}
