/**
 * Nigerian regulatory constants that the server enforces and both clients explain.
 *
 * The clients only display these; enforcement is server-side in `limits.ts`. The label is built here
 * so every surface shows the same string (mobile's `formatNaira` would add `.00`). Grouping avoids
 * `Intl` because Metro/Hermes `Intl` support varies by engine build; `regulation.test.ts` pins the
 * output.
 */

/** Group a whole number of naira with thousands separators, without Intl. */
function groupThousands(value: number): string {
  return Math.trunc(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * CBN device-change rule: for `CBN_REACTIVATION_HOURS` after switching devices a flat
 * ceiling applies, overriding the customer's tier limits wherever it is stricter.
 *
 * Enforced in `api-server/src/limits.ts`. Clients only display it, since a device is untrusted.
 */
export const CBN_REACTIVATION_DAILY_LIMIT = 20_000;

/** How long the ceiling above stays in force after a device change. */
export const CBN_REACTIVATION_HOURS = 24;

/**
 * The ceiling as a customer reads it: `₦20,000`.
 *
 * Matches the server's `formatLimit` output exactly.
 */
export const CBN_REACTIVATION_DAILY_LIMIT_LABEL = `₦${groupThousands(CBN_REACTIVATION_DAILY_LIMIT)}`;
