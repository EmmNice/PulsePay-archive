/**
 * Small pieces every page uses.
 *
 * `formatDateTime` is here rather than inline because `toLocaleString()` with no arguments
 * renders differently per browser and per OS locale — including the month/day order, which
 * for a payment date is genuinely ambiguous. Pinning an explicit format makes a support
 * conversation about "the payment on 03/04" possible.
 */
import type { ReactNode } from "react";

/** e.g. "18 Aug 2026, 12:05". Unambiguous month, 24-hour clock. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** e.g. "18 Aug 2026". For a column where the time is noise. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

/**
 * The page title and its one-line explanation.
 *
 * The lede is not decoration: a merchant landing on "Discrepancies" needs to know what that
 * queue is before they can act on it, and a heading alone does not say.
 */
export function PageHeader({
  title,
  lede,
  actions,
}: {
  readonly title: string;
  readonly lede?: ReactNode;
  readonly actions?: ReactNode;
}) {
  return (
    <div className="page-header">
      <div className="page-header__text">
        <h1 className="pp-page-title">{title}</h1>
        {lede ? <p className="page-lede">{lede}</p> : null}
      </div>
      {actions ? <div className="page-header__actions">{actions}</div> : null}
    </div>
  );
}
