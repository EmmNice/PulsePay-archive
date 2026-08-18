/**
 * Skeleton loading states.
 *
 * WHY SKELETONS AND NOT A SPINNER, for data views: a skeleton that matches the shape of what
 * is coming keeps the layout from jumping when it arrives, and tells the user what to expect.
 *
 * WHY THEY ARE `aria-hidden` UNDER A LIVE REGION: a screen reader must not read out eight
 * meaningless placeholder rows. The container announces "Loading" once via `role="status"`,
 * and the shapes themselves are hidden. This is the part most skeleton implementations get
 * wrong.
 *
 * A skeleton NEVER contains a plausible-looking number. It is grey blocks only — a shimmering
 * "₦12,340.00" that later resolves to something else is a fabricated figure, however briefly.
 */
import { variantClass } from "../lib/cx.js";

export interface SkeletonProps {
  readonly width?: string;
  readonly height?: string;
  readonly radius?: "sm" | "md" | "full";
  readonly className?: string;
}

export function Skeleton({ width, height, radius = "sm", className }: SkeletonProps) {
  return (
    <span
      className={variantClass("pp-skeleton", { radius }, className)}
      style={{ width, height }}
      aria-hidden="true"
    />
  );
}

/**
 * A loading placeholder for a table.
 *
 * `columns` should match the real table so the transition is not a re-layout.
 */
export function SkeletonTable({
  rows = 5,
  columns = 4,
  label = "Loading",
}: {
  readonly rows?: number;
  readonly columns?: number;
  readonly label?: string;
}) {
  return (
    <div className="pp-skeleton-table" role="status" aria-live="polite" aria-busy="true">
      <span className="pp-sr-only">{label}</span>
      {Array.from({ length: rows }, (_, rowIndex) => (
        <div className="pp-skeleton-table__row" key={rowIndex}>
          {Array.from({ length: columns }, (_, columnIndex) => (
            <Skeleton
              key={columnIndex}
              height="14px"
              // Varied widths so it reads as content rather than as a grid of identical bars.
              width={columnIndex === 0 ? "40%" : columnIndex === columns - 1 ? "22%" : "60%"}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/** A loading placeholder for a stat or a card body. */
export function SkeletonBlock({
  lines = 3,
  label = "Loading",
}: {
  readonly lines?: number;
  readonly label?: string;
}) {
  return (
    <div className="pp-skeleton-block" role="status" aria-live="polite" aria-busy="true">
      <span className="pp-sr-only">{label}</span>
      {Array.from({ length: lines }, (_, index) => (
        <Skeleton key={index} height="12px" width={index === lines - 1 ? "55%" : "100%"} />
      ))}
    </div>
  );
}
