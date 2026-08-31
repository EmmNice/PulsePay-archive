/**
 * src/lib/formatDate.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Date formatting that cannot take a screen down.
 *
 * ## The bug class this closes
 *
 * `date-fns`' `format()` does not return a placeholder for a date it cannot read — it
 * **throws** `RangeError: Invalid time value`. And `new Date(x)` produces an `Invalid Date`
 * rather than throwing, for every one of these:
 *
 *   - `null` and `undefined` (→ `new Date(null)` is epoch, `new Date(undefined)` is invalid)
 *   - `""`, or any string the engine cannot parse
 *   - a Postgres timestamp shape Safari rejects but Chrome accepts — `"2026-08-31 17:44:33"`
 *     with a space instead of `T` is the classic one, and it parses in Chrome and is
 *     `Invalid Date` in Safari
 *   - a numeric epoch that arrived as a string
 *
 * Put together: `format(new Date(row.createdAt), "MMM d")` throws during render whenever a
 * row carries a null or unusual timestamp. React has no recovery for a throw in render, so
 * the whole subtree unmounts and the error boundary shows a full-screen failure. **One bad
 * timestamp in one row of one list takes out the entire screen** — and in `Layout`, which
 * every signed-in screen is wrapped in, it takes out every screen.
 *
 * The 44 call sites this replaced were all written as `format(new Date(x), "…")`. Several
 * had a `x ? … : "—"` guard, which reads like protection but is not: it covers null and
 * undefined and does nothing about a string that fails to parse, which is the case that
 * actually varies by browser.
 *
 * ## Why a fallback and not a throw
 *
 * A missing or unreadable timestamp is a display problem, not a correctness problem. The
 * amount, the status, the reference and the recipient are all still true and still worth
 * showing. Rendering "—" in one field is the proportionate response; blanking the page is
 * not.
 */

import { format } from "date-fns";

/**
 * Format a timestamp of unknown provenance, or return `fallback`.
 *
 * @param value    Anything an API might have put in a timestamp field.
 * @param pattern  A date-fns format pattern.
 * @param fallback Rendered when the value is not a usable date. "—" by default, which is
 *                 what the guarded call sites already displayed.
 */
export function formatDate(
  value: string | number | Date | null | undefined,
  pattern: string,
  fallback = "—",
): string {
  if (value === null || value === undefined || value === "") return fallback;

  const date = value instanceof Date ? value : new Date(value);
  /*
   * `getTime()` is NaN for an Invalid Date. Checked explicitly rather than relying on
   * `format` to throw, because the point is to never enter `format` with a bad value —
   * catching the throw would work but would also swallow genuine pattern mistakes, which
   * are a developer error worth surfacing.
   */
  if (Number.isNaN(date.getTime())) return fallback;

  try {
    return format(date, pattern);
  } catch {
    /*
     * Belt and braces. `format` can also throw on an unsupported pattern token, and while
     * that is a coding mistake rather than bad data, a date label is never worth a blank
     * screen. The pattern is a literal at every call site, so a mistake here surfaces
     * immediately in development as a visible "—" on a field that should show a date.
     */
    return fallback;
  }
}
