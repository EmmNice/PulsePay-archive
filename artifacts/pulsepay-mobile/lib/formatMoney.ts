/**
 * Money display formatting. Pure, and deliberately free of any React Native import.
 *
 * ## Why this is its own file
 *
 * `formatNaira` used to live in `lib/api.ts`, which imports `react-native` and
 * `@react-native-async-storage/async-storage`. Vitest cannot parse React Native's
 * `index.js` (it uses Flow's `import typeof` syntax), so nothing in `api.ts` was
 * reachable from a test — which is precisely why the defect below shipped and then
 * survived. Every other tested module in this app is a pure `lib/*` module for the
 * same reason.
 *
 * The formatter is pure: an amount in, a string out. It has no business sitting
 * behind a transport layer, and moving it here makes the one money-display seam in
 * the app testable. `api.ts` re-exports it, so every existing
 * `import { formatNaira } from '@/lib/api'` keeps working unchanged.
 */

/**
 * Format an amount as naira, with thousands separators.
 *
 * ## Why the parameter is `string | number`
 *
 * It was typed `number` and was being handed STRINGS, which silently produced
 * unformatted output. `balance` comes from a PostgreSQL `numeric` column, and both
 * node-postgres and Drizzle return those as strings to avoid float precision loss —
 * correct of them, and the mobile `Wallet` type nonetheless declared
 * `balance: number`. The wrong declaration did not merely fail to catch the bug; it
 * asserted the bug was impossible.
 *
 * The failure was quiet rather than loud, which is why it shipped. `String.prototype`
 * *has* a `toLocaleString`, so `"19000.00".toLocaleString('en-NG', { … })` does not
 * throw — it ignores the options and returns the string unchanged. So the balance
 * hero rendered `₦19000.00` while the transaction rows a few pixels below showed
 * `-₦1,000.00`, because `TransactionItem` happens to coerce with `Number()` first.
 * Same helper, same screen, two different results.
 *
 * Coercing HERE rather than at the call sites because this is the single formatting
 * seam for money in the app: one fix covers every screen, and no future caller can
 * reintroduce it by forgetting to convert.
 */
export function formatNaira(amount: string | number | null | undefined): string {
  const value = typeof amount === 'number' ? amount : Number(amount ?? 0);
  /*
   * A non-numeric value renders as ₦0.00 rather than "₦NaN".
   *
   * Deliberate: this is a display helper, and showing a customer "₦NaN" where their
   * balance should be is alarming in a way that is out of all proportion to whatever
   * caused it. The wrongness still shows — a zero where money should be is visible —
   * without implying the account is broken.
   */
  const safe = Number.isFinite(value) ? value : 0;
  return `₦${safe.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Parse a money value that may arrive as a `numeric` string, or null when it is not
 * a usable number.
 *
 * Null rather than NaN on bad input, because NaN compares false against everything:
 * a `balance` of NaN silently passes an `amount > balance` check, which is how the
 * transfer form ended up letting an over-balance amount through to the PIN step.
 */
export function parseAmount(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  /*
   * A blank string is checked BEFORE `Number()`, because `Number('')` is 0 — not
   * NaN. Without this an absent balance parses as a real balance of zero, and the
   * transfer form then tells the customer every amount is "more than you have"
   * while their actual money sits in the account. "Unknown" and "zero" are
   * different facts and must not collapse into one.
   */
  if (raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
