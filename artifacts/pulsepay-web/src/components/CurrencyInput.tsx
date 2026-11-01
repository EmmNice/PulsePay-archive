/**
 * The one amount field, for web and admin.
 *
 * Same contract as `pulsepay-mobile/components/CurrencyInput.tsx`: the caller owns a clean
 * string (digits, at most one dot, no separators) and the grouped string is displayed. A string
 * is used because a number cannot hold "1500." mid-typing. `onChangeNumber` gives null when
 * empty, so ₦0 and an empty field are distinct.
 *
 * Unlike mobile, the caret is managed here: inserting a separator left of the caret shifts it,
 * so it is restored by counting digits before it. `type="number"` would reject "20,000", so the
 * field is `type="text"` with `inputMode="decimal"`.
 */
import { forwardRef, useCallback, useLayoutEffect, useRef, useState } from "react";
import { amountToWords } from "@workspace/statement-period";

import { cn } from "@/lib/utils";
import { groupAmountInput, parseAmountInput, sanitiseAmountInput } from "@workspace/money-rules";

export interface CurrencyInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> {
  /** The clean value: digits and at most one dot. Never a grouped string. */
  value: string;
  /** The new clean value. Store this. */
  onChangeValue: (clean: string) => void;
  /** The parsed number, or null when there is nothing usable yet. For the payload. */
  onChangeNumber?: (amount: number | null) => void;
  /** Show the spelled-out amount under the field. On by default. */
  showWords?: boolean;
  /** Render the currency prefix inside the field. On by default. */
  showSymbol?: boolean;
  /**
   * Which currency the field is denominated in. Naira by default.
   *
   * `amountToWords` only spells naira, so `USD` hides the words preview. Grouping, sanitising
   * and caret handling apply either way.
   */
  currency?: "NGN" | "USD";
  /** A message shown in place of the words preview. */
  error?: string;
  /** Extra classes for the wrapper, not the input. */
  wrapperClassName?: string;
}

export const CurrencyInput = forwardRef<HTMLInputElement, CurrencyInputProps>(
  function CurrencyInput(
    {
      value,
      onChangeValue,
      onChangeNumber,
      showWords = true,
      showSymbol = true,
      currency = "NGN",
      error,
      className,
      wrapperClassName,
      placeholder = "0.00",
      id,
      ...rest
    },
    forwardedRef,
  ) {
    const innerRef = useRef<HTMLInputElement | null>(null);
    /** Where to put the caret after the next paint, or null to leave it alone. */
    const [caret, setCaret] = useState<number | null>(null);

    const setRefs = useCallback(
      (node: HTMLInputElement | null) => {
        innerRef.current = node;
        if (typeof forwardedRef === "function") forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
      },
      [forwardedRef],
    );

    /*
     * Restore the caret after React writes the regrouped value. A layout effect avoids
     * painting a frame with the caret in the wrong place.
     */
    useLayoutEffect(() => {
      if (caret === null) return;
      const el = innerRef.current;
      if (el) el.setSelectionRange(caret, caret);
      setCaret(null);
    }, [caret, value]);

    const handleChange = useCallback(
      (event: React.ChangeEvent<HTMLInputElement>) => {
        const el = event.target;
        const rawCaret = el.selectionStart ?? el.value.length;

        // Count digits, not characters, before the caret; regrouping does not change that count.
        const digitsBefore = (el.value.slice(0, rawCaret).match(/[\d.]/g) ?? []).length;

        const clean = sanitiseAmountInput(el.value);
        onChangeValue(clean);
        onChangeNumber?.(parseAmountInput(clean));

        // Walk the regrouped string until the same number of digits has been passed.
        const grouped = groupAmountInput(clean);
        let seen = 0;
        let next = grouped.length;
        for (let i = 0; i < grouped.length; i++) {
          if (/[\d.]/.test(grouped[i])) seen++;
          if (seen === digitsBefore) {
            next = i + 1;
            break;
          }
        }
        setCaret(digitsBefore === 0 ? 0 : next);
      },
      [onChangeValue, onChangeNumber],
    );

    /*
     * Words come from the parsed number, so "1500." and "1500" read the same. Null renders
     * nothing rather than "Zero naira".
     */
    const words =
      showWords && currency === "NGN" ? amountToWords(parseAmountInput(value)) : null;
    const describedBy = id ? `${id}-hint` : undefined;

    return (
      <div className={cn("space-y-1.5", wrapperClassName)}>
        <div
          className={cn(
            "flex items-center gap-2 rounded-md border bg-background px-3",
            "h-11 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1",
            error ? "border-destructive" : "border-input",
          )}
        >
          {showSymbol ? (
            <span
              className={cn(
                "select-none font-bold",
                value ? "text-foreground" : "text-muted-foreground",
              )}
              aria-hidden="true"
            >
              {currency === "USD" ? "$" : "₦"}
            </span>
          ) : null}
          <input
            {...rest}
            id={id}
            ref={setRefs}
            /* `type="number"` cannot render separators; see the note at the top. */
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={groupAmountInput(value)}
            onChange={handleChange}
            placeholder={placeholder}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            /* Screen readers announce the spelled-out amount instead of a string of digits. */
            aria-valuetext={words ?? undefined}
            className={cn(
              "w-full bg-transparent py-2 text-base font-semibold tabular-nums outline-none",
              "placeholder:font-normal placeholder:text-muted-foreground",
              className,
            )}
          />
        </div>

        {/* One line below the field: the error if there is one, otherwise the words. */}
        {error ? (
          <p id={describedBy} className="text-xs font-medium text-destructive">
            {error}
          </p>
        ) : words ? (
          <p id={describedBy} className="text-xs font-medium text-muted-foreground">
            {words}
          </p>
        ) : null}
      </div>
    );
  },
);
