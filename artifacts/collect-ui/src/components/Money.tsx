/**
 * Money display.
 *
 * The ONLY way an amount reaches the screen in any of the three apps. Every instance is
 * tabular-figure aligned (`.pp-num`) so a column of amounts lines up on the decimal point
 * and a changing balance does not shift horizontally.
 *
 * `<data value>` is the correct element: it carries the machine-readable minor-unit integer
 * alongside the human string, so a screen reader, a copy-paste, or a future export reads the
 * exact figure rather than a grouped and symbol-prefixed approximation of it.
 */
import { variantClass } from "../lib/cx.js";
import { type FormatMinorOptions, amountParts, formatMinor } from "../lib/money.js";

export interface MoneyProps extends FormatMinorOptions {
  /** Integer minor units, exactly as the API returned them. */
  readonly minor: number;
  readonly currency: string;
  readonly size?: "sm" | "md" | "lg" | "display";
  /** Colour a credit green and a debit red. Off by default: most amounts are just amounts. */
  readonly tone?: "default" | "directional" | "muted";
  /** Render the fractional part smaller — for the single large figure on a checkout page. */
  readonly emphasiseMajor?: boolean;
  readonly className?: string;
}

export function Money({
  minor,
  currency,
  size = "md",
  tone = "default",
  emphasiseMajor = false,
  bare,
  signed,
  className,
}: MoneyProps) {
  const direction = tone === "directional" ? (minor < 0 ? "down" : minor > 0 ? "up" : null) : null;
  const classes = variantClass(
    "pp-money",
    { size, tone: tone === "default" ? "default" : tone, direction },
    ["pp-num", className],
  );

  if (emphasiseMajor) {
    const parts = amountParts(minor, currency);
    return (
      <data className={classes} value={String(minor)}>
        {parts.sign}
        {bare ? null : <span className="pp-money__symbol">{parts.symbol}</span>}
        <span className="pp-money__whole">{parts.whole}</span>
        {parts.fraction ? <span className="pp-money__fraction">{parts.fraction}</span> : null}
      </data>
    );
  }

  return (
    <data className={classes} value={String(minor)}>
      {formatMinor(minor, currency, { bare, signed })}
    </data>
  );
}
