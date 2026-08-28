/**
 * A typed date field — YYYY/MM/DD, slashes inserted as the customer types.
 *
 * ## Why this replaces `type="date"`
 *
 * The native picker looks like the obvious choice, and for a date near today it is.
 * For the three dates PulsePay actually asks for it is the wrong control:
 *
 *   - A date of birth is thirty-odd years in the past. `type="date"` opens on the
 *     current month, so the customer either pages back four hundred times or
 *     discovers the year is separately editable. Typing `1990/01/15` is six seconds.
 *   - Its rendering is entirely browser-controlled and its display order follows the
 *     BROWSER locale, not ours. The same PulsePay field shows `mm/dd/yyyy` to a
 *     customer whose Chrome is set to en-US and `dd/mm/yyyy` to one on en-GB, which
 *     is a silent data-entry error rather than a cosmetic one: `05/11` is either
 *     5 November or 11 May and nothing on screen says which.
 *   - It disagrees with the mobile app, which has to hand-roll the field anyway.
 *     Two different formats for one KYC flow is how a customer ends up typing a
 *     date that fails at submit.
 *
 * So both clients now share `@workspace/date-input`, and both ask for YYYY/MM/DD —
 * one fixed order, the same one the API stores, on every browser.
 *
 * ## The value contract
 *
 * The PARENT holds ISO `YYYY-MM-DD`, exactly as it did with `type="date"`, so this
 * is a drop-in swap for the callers and the shared `validateTier2Step` keeps working
 * unchanged. Only the separator differs from what is displayed.
 *
 * A value that does not parse yields `""` to the parent rather than a partial
 * string. That matters: `15/01/20` must not reach the draft, or the wizard's
 * validator would accept a year of `20` and the provider would reject the bundle
 * after the customer had finished all five steps.
 */
import { useEffect, useState } from "react";

import { Input } from "@/components/ui/input";
import {
  DATE_INPUT_MAX_LENGTH,
  DATE_INPUT_PLACEHOLDER,
  formatDateInput,
  parseDateInput,
  toDateInputDisplay,
  type DateInputRule,
} from "@workspace/date-input";

type DateInputProps = {
  /** ISO `YYYY-MM-DD`, or `""` when unset or incomplete. */
  value: string;
  /** Called with ISO `YYYY-MM-DD`, or `""` while the value is not yet a date. */
  onChange: (iso: string) => void;
  /** Calendar and range limits — see `DATE_OF_BIRTH_RULE` and friends. */
  rule?: DateInputRule;
  className?: string;
  "data-testid"?: string;
  id?: string;
  disabled?: boolean;
  "aria-invalid"?: boolean;
};

export function DateInput({
  value,
  onChange,
  rule = {},
  className,
  ...rest
}: DateInputProps) {
  const [display, setDisplay] = useState(() => toDateInputDisplay(value));

  /*
   * Follow the parent when IT changes the value — a cleared draft, or a value
   * loaded from the server after first render.
   *
   * Guarded by comparing against what this field currently represents, so it does
   * not fight the customer mid-type: while `display` is `15/01/20` the parent holds
   * `""`, which is what this field is already reporting, so nothing is overwritten.
   */
  useEffect(() => {
    const parsed = parseDateInput(display, rule);
    const represented = parsed.ok ? parsed.iso : "";
    if (value !== represented) setDisplay(toDateInputDisplay(value));
    // `display` is deliberately not a dependency: this effect exists to react to
    // the PARENT, and including it would re-run on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return (
    <Input
      // `inputMode="numeric"` brings up the digit keypad on a phone without the
      // spinner and locale parsing that `type="number"` would add.
      type="text"
      inputMode="numeric"
      autoComplete="off"
      placeholder={DATE_INPUT_PLACEHOLDER}
      maxLength={DATE_INPUT_MAX_LENGTH}
      className={className}
      value={display}
      onChange={(e) => {
        const next = formatDateInput(e.target.value);
        setDisplay(next);
        const parsed = parseDateInput(next, rule);
        onChange(parsed.ok ? parsed.iso : "");
      }}
      {...rest}
    />
  );
}
