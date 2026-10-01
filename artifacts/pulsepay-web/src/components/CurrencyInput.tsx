/**
 * The one amount field, for web and admin.
 *
 * The React counterpart of `pulsepay-mobile/components/CurrencyInput.tsx`, with the same state
 * contract: the caller owns a CLEAN string (digits, at most one dot, no separators) and the
 * GROUPED string is what gets displayed.
 *
 * ## Why a clean string and not a number
 *
 * A number cannot represent "1500." — the instant after the decimal point is pressed — so a
 * number-backed field either deletes the dot the user just typed or keeps a shadow string
 * anyway. `onChangeNumber` gives the payload value, `null` while there is nothing usable, so a
 * caller testing `if (!amount)` cannot confuse ₦0 with an empty field.
 *
 * ## Why the caret is managed here and not on mobile
 *
 * On React Native the field only grows at the end while typing on a numeric keypad, so the
 * platform's own caret behaviour is correct and touching it causes the Android
 * jump-to-position-0 bug. In a browser the user has a real cursor and arrow keys, and inserting
 * a separator to the LEFT of the caret shifts everything right — so typing a digit into the
 * middle of "200,000" would leave the caret one character behind where it belongs. So the
 * offset is recomputed from the number of digits before the caret, which is invariant under
 * regrouping.
 *
 * ## `type="text"`, not `type="number"`
 *
 * `type="number"` cannot display separators at all — the browser rejects "20,000" as an invalid
 * value and silently clears the field. It also brings a spinner nobody wants on a money input
 * and a scroll-wheel gesture that can change an amount by accident. `inputMode="decimal"` gets
 * the numeric keypad on mobile browsers without any of that.
 */
import { forwardRef, useCallback, useLayoutEffect, useRef, useState } from "react";
import { amountToWords } from "@workspace/statement-period";

import { cn } from "@/lib/utils";
import { groupAmountInput, parseAmountInput, sanitiseAmountInput } from "@workspace/money-rules";

export interface CurrencyInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> {
  /** The CLEAN value: digits and at most one dot. Never a grouped string. */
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
   * Mirrors the mobile component's prop of the same name. Two card screens are genuinely not
   * in naira — withdrawing from a USD card, and setting a USD card's per-transaction limit —
   * and `amountToWords` spells naira and kobo specifically ("Twenty thousand naira"), so `USD`
   * suppresses the words preview rather than printing a sentence naming the wrong currency.
   * The grouping, the single-dot sanitiser and the caret handling apply either way.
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
     * Restore the caret AFTER React has written the regrouped value into the DOM.
     *
     * `useLayoutEffect` and not `useEffect`: the browser must not paint a frame with the caret
     * in the wrong place, because on a fast typist that reads as the cursor jumping about.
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

        /*
         * Count DIGITS before the caret rather than characters.
         *
         * That count is invariant under regrouping — inserting a comma does not change how many
         * digits precede the cursor — so it is the only stable thing to restore against.
         */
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
     * The words, from the parsed number rather than the string, so "1500." and "1500" read the
     * same. Null renders NOTHING — a preview saying "Zero naira" under a field being typed into
     * looks like a stuck control.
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
            /*
             * `text`, not `number`. See the note at the top: `type="number"` cannot render
             * separators and silently clears a value containing them.
             */
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={groupAmountInput(value)}
            onChange={handleChange}
            placeholder={placeholder}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            /*
             * The spelled-out amount is the announced value, so a screen-reader user gets the
             * same protection against a misread digit as the preview line gives a sighted one —
             * rather than hearing "two zero zero zero zero".
             */
            aria-valuetext={words ?? undefined}
            className={cn(
              "w-full bg-transparent py-2 text-base font-semibold tabular-nums outline-none",
              "placeholder:font-normal placeholder:text-muted-foreground",
              className,
            )}
          />
        </div>

        {/*
          One line below the field: the error if there is one, otherwise the words. Never both,
          and the error wins — two messages under a money field compete for the glance that is
          supposed to catch the typo.
        */}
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
