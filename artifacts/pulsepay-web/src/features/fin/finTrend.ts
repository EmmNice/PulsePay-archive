/**
 * The spending-trend badge on Fin's summary strip.
 *
 * ## Why this exists on web now
 *
 * The mobile client has had `trendPresentation` in `lib/aiLogic.ts` since the trend cell was
 * reported as looking broken. Web never got it, so the same three situations still collapse
 * into two unhelpful renderings there:
 *
 *   1. **No prior period to compare** — a new account. Web shows a bare `—`.
 *   2. **Spent exactly the same as last period** — also a bare `—`, because
 *      `changePercent` is 0 and `direction` is `"same"`, which the web cell treats as no data.
 *   3. **A real rise or fall** — web shows `+12%`, with the direction carried only by colour
 *      and a small arrow icon.
 *
 * A bare em-dash tells the customer nothing and reads as a bug, which is precisely what was
 * reported on mobile before it was fixed there. Case 1 and case 2 are different facts and
 * deserve different words.
 *
 * The server has been sending `hasPrevious` from `GET /api/money/summary` all along —
 * `hasPrevious: previousPeriodOut > 0`, with a comment saying it exists so a client "cannot
 * tell 'no history to compare yet' from 'spent exactly the same as last period'". Web's
 * `MoneySummaryData` type simply omitted the field, so the information was arriving and being
 * discarded.
 *
 * ## Why this is duplicated rather than shared
 *
 * There is no shared package between the two clients — the same reason `parseFinBlocks` and the
 * Fin mark geometry are duplicated, and it is noted in `lib/aiLogic.ts` too. The behaviour is
 * asserted against mobile's copy by a test rather than left to drift.
 */

export type TrendTone = "warning" | "success" | "muted";

export interface PeriodComparison {
  previousPeriodOut?: number;
  changePercent: number;
  direction: "up" | "down" | "same" | string;
  /** True only when a prior period with spending existed to compare against. */
  hasPrevious?: boolean;
}

/**
 * How to render the trend cell.
 *
 * Spending UP is a `warning` and DOWN is a `success` — money leaving faster is the thing worth
 * noticing. The arrow is part of the label rather than a separate icon so the direction is
 * legible without relying on colour, which matters for the roughly 1 in 12 men with a
 * red/green deficiency and for anyone reading in bright sunlight.
 */
export function trendPresentation(comparison: PeriodComparison | undefined | null): {
  label: string;
  tone: TrendTone;
} {
  /*
   * `hasPrevious === false` is the explicit "nothing to compare" signal. Checked before the
   * zero-change case because both arrive as `changePercent: 0, direction: "same"` and only this
   * field separates them.
   */
  if (!comparison || comparison.hasPrevious === false) {
    return { label: "New", tone: "muted" };
  }
  if (comparison.direction === "same" || comparison.changePercent === 0) {
    /*
     * A prior period existed and spending did not move. When `hasPrevious` is absent — an older
     * server, or a response from before the field was added — fall back to "New", which is the
     * safe, non-alarming reading: claiming spending was "Flat" against a period we cannot
     * confirm existed would be asserting something we do not know.
     */
    return { label: comparison.hasPrevious ? "Flat" : "New", tone: "muted" };
  }
  if (comparison.direction === "up") {
    return { label: `↑ ${Math.abs(comparison.changePercent)}%`, tone: "warning" };
  }
  if (comparison.direction === "down") {
    return { label: `↓ ${Math.abs(comparison.changePercent)}%`, tone: "success" };
  }
  // An unrecognised direction. "New" rather than a guess at a percentage nobody can interpret.
  return { label: "New", tone: "muted" };
}
