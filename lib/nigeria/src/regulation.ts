/**
 * Nigerian regulatory constants that the server enforces and both clients explain.
 *
 * ## Why these moved here
 *
 * `CBN_REACTIVATION_DAILY_LIMIT` was already a single constant on the server — `limits.ts`
 * owns it, and `device-auth.ts` carries a note that it "used to carry its own copy of the
 * 20_000 figure, a fifth independent definition of the same rule". That consolidation
 * stopped at the server boundary, and the clients then typed the number out by hand three
 * more times:
 *
 *   - `pulsepay-web/src/pages/Login.tsx` — twice, on the reactivation notice and the
 *     post-login toast.
 *   - `pulsepay-mobile/app/(auth)/reactivate.tsx` — once, in the same explanation.
 *
 * None of them enforces anything: the ceiling is applied server-side in `limits.ts`, which
 * is correct and does not change. What they do is TELL THE CUSTOMER the figure, which makes
 * them three copies of a number that a customer will act on and that nothing kept in step
 * with the server.
 *
 * ## Why the label lives here too, and not in each client's money formatter
 *
 * Because the two formatters disagree. The server's `formatLimit` renders `₦20,000`, and
 * mobile's `formatNaira` is hard-wired to two decimal places and would render
 * `₦20,000.00`. Letting each surface pick would reproduce the exact defect this codebase
 * has already hit twice and written up at length — "The same number, two formats, six lines
 * apart" (`airtime.tsx`), "Same number, two formats, one screen" (`card-detail.tsx`).
 *
 * One number, one rendering, three consumers.
 *
 * ## No Intl
 *
 * The grouping is done by hand rather than with `toLocaleString("en-NG")`. This module is
 * consumed by three different bundlers, one of them Metro/Hermes, whose `Intl` support
 * depends on how the engine was built. The value is a fixed constant, so there is nothing
 * to gain from a locale-aware path and a whole class of environment-specific difference to
 * avoid. `regulation.test.ts` pins the output.
 */

/** Group a whole number of naira with thousands separators. Intl-free, see above. */
function groupThousands(value: number): string {
  return Math.trunc(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * CBN device-change rule: for `CBN_REACTIVATION_HOURS` after switching devices a flat
 * ceiling applies, overriding the customer's tier limits wherever it is stricter.
 *
 * Enforced in `api-server/src/limits.ts`. Never enforce it on a client — a device is an
 * untrusted client, and this constant is here to be *displayed*, not to gate anything.
 */
export const CBN_REACTIVATION_DAILY_LIMIT = 20_000;

/** How long the ceiling above stays in force after a device change. */
export const CBN_REACTIVATION_HOURS = 24;

/**
 * The ceiling as a customer reads it: `₦20,000`.
 *
 * Matches the server's `formatLimit` output exactly, so the figure in a client's
 * explanation and the figure in a server-generated limit message are the same string.
 */
export const CBN_REACTIVATION_DAILY_LIMIT_LABEL = `₦${groupThousands(CBN_REACTIVATION_DAILY_LIMIT)}`;
