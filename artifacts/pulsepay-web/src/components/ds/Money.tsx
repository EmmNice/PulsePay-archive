import * as React from "react";

import { cn } from "@/lib/utils";
import { NAIRA, formatAmount, formatNairaCompact, toAmount } from "@/lib/format";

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
  value: number | string | null | undefined;
  direction?: MoneyDirection;
  size?: MoneySize;
  kobo?: boolean;
  signed?: boolean;
  hidden?: boolean;
  compact?: boolean;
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

    if (amount === null) {
      return (
        <span ref={ref} className={base} data-numeric {...props}>
          <span aria-hidden="true">{"\u2014"}</span>
          <span className="sr-only">Amount unavailable</span>
        </span>
      );
    }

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
