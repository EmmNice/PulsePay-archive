import * as React from "react";

import { cn } from "@/lib/utils";
import { NAIRA, formatAmount, formatNairaCompact, toAmount } from "@/lib/format";

/**
 * The single money renderer for PulsePay.
 *
 * Why this exists: the audit found 85+ hand-rolled `toLocaleString` calls with
 * six different option sets, and amount colouring decided ad hoc per screen.
 * A banking product cannot render the same figure two different ways.
 *
 * Colour policy (see index.css for the full rationale):
 *   in       -> emerald. Money arriving in the customer's balance.
 *   out      -> strong neutral, NOT red. Spending is normal; red is reserved
 *               for failure so that red keeps its meaning.
 *   neutral  -> inherits colour. Use inside review screens and receipts where
 *               the amount is a fact, not an event.
 *
 * Every amount is rendered with tabular figures so columns of numbers align
 * and a value does not jump width as it updates.
 */

export type MoneyDirection = "in" | "out" | "neutral" | "auto";
export type MoneySize = "display" | "title" | "heading" | "body" | "caption";

const SIZE_CLASS: Record<MoneySize, string> = {
  display: "text-display",
  title: "text-title",
  heading: "text-heading",
  body: "text-body-strong",
  caption: "text-caption",
};

const DIRECTION_CLASS: Record<Exclude<MoneyDirection, "auto">, string> = {
  in: "text-money-in",
  out: "text-money-out",
  neutral: "",
};

export interface MoneyProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, "children"> {
  /** Naira amount. Accepts the decimal strings Postgres numeric columns emit. */
  value: number | string | null | undefined;
  direction?: MoneyDirection;
  size?: MoneySize;
  /** Show kobo. Default true — "₦1,000" is ambiguous against "₦1,000.40". */
  kobo?: boolean;
  /** Prefix an explicit + or − sign. Used in ledgers and cash-flow views. */
  signed?: boolean;
  /** Mask the value, for the balance-hidden state. */
  hidden?: boolean;
  /** Abbreviate to ₦1.2m / ₦840k. For charts and dense summary tiles only. */
  compact?: boolean;
  /** Render the ₦ symbol slightly lighter. Default true; off inside receipts. */
  deemphasiseSymbol?: boolean;
}

const Money = React.forwardRef<HTMLSpanElement, MoneyProps>(
  (
    {
      value,
      direction = "neutral",
      size = "body",
      kobo = true,
      signed = false,
      hidden = false,
      compact = false,
      deemphasiseSymbol = true,
      className,
      ...props
    },
    ref,
  ) => {
    const amount = toAmount(value);

    const resolvedDirection: Exclude<MoneyDirection, "auto"> =
      direction === "auto"
        ? amount === null
          ? "neutral"
          : amount < 0
            ? "out"
            : "in"
        : direction;

    const base = cn(
      "inline-flex items-baseline whitespace-nowrap",
      SIZE_CLASS[size],
      DIRECTION_CLASS[resolvedDirection],
      className,
    );

    if (hidden) {
      return (
        <span ref={ref} className={base} {...props}>
          <span aria-hidden="true">{"\u2022".repeat(6)}</span>
          <span className="sr-only">Balance hidden</span>
        </span>
      );
    }

    // Unknown amount: show an em dash rather than "NaN" or "₦0.00", which
    // would be a factual claim about the customer's money that we cannot make.
    if (amount === null) {
      return (
        <span ref={ref} className={base} data-numeric {...props}>
          <span aria-hidden="true">{"\u2014"}</span>
          <span className="sr-only">Amount unavailable</span>
        </span>
      );
    }

    // Build a screen-reader-friendly label: "1,250.00 Naira" or "1,250.00 Naira debit"
    const srAmount = formatAmount(Math.abs(amount), kobo);
    const srDirection = resolvedDirection === "out" ? " debit" : resolvedDirection === "in" ? " credit" : "";
    const srLabel = `${srAmount} Naira${srDirection}`;

    if (compact) {
      const text = formatNairaCompact(amount);
      return (
        <span ref={ref} className={base} data-numeric aria-label={srLabel} {...props}>
          <span aria-hidden="true">
            {signed && amount > 0 ? "+" : ""}
            {text}
          </span>
        </span>
      );
    }

    const sign = signed
      ? amount < 0
        ? "\u2212"
        : "+"
      : amount < 0
        ? "\u2212"
        : "";

    return (
      <span ref={ref} className={base} data-numeric aria-label={srLabel} {...props}>
        {sign && <span aria-hidden="true">{sign}</span>}
        <span
          className={cn(
            "font-semibold",
            deemphasiseSymbol && "opacity-70",
          )}
          style={deemphasiseSymbol ? { fontSize: "0.8em" } : undefined}
          aria-hidden="true"
        >
          {NAIRA}
        </span>
        <span aria-hidden="true">{formatAmount(amount, kobo)}</span>
      </span>
    );
  },
);
Money.displayName = "Money";

export { Money };
