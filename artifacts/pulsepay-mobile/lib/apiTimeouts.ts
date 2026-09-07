/**
 * How long a request may take — and nothing else.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is its own module
 *
 * The same reason `apiBase.ts` is. These constants lived in `lib/api.ts`, which imports
 * `react-native`, `expo-secure-store` and the request-signing helpers — and this project's Vitest
 * setup cannot parse `react-native`'s entry point, because it ships Flow syntax that Rollup rejects.
 * So anything importing `lib/api.ts` is untestable by construction.
 *
 * That matters here because these two numbers have to stay in a specific ORDER relative to a deadline
 * that lives in the api-server, and an ordering nobody can assert is an ordering that drifts. It has
 * already drifted once: the server's vend deadline was raised from 35s to 60s for cable, which
 * silently put it ABOVE the client's 45s budget — meaning the app would abandon a request the server
 * went on to complete. That is the same "unresolved payment" bug the whole sequence started with,
 * moved to the client end.
 *
 * `lib/api.ts` re-exports both, so every existing import keeps working and there is one definition.
 */

/**
 * The budget for an ordinary request.
 *
 * Every call the app makes apart from a bill vend answers in well under a second, so this is
 * deliberately tight: a hung read should fail fast and let the customer retry, not hold them.
 *
 * It was a bare `await fetch(...)` with no bound at all, which on React Native falls back to
 * undici's `headersTimeout` — 300 seconds against an open-but-silent socket.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;

/**
 * The budget for a BILL PURCHASE, which is far slower than anything else the app does.
 *
 * ## Why it cannot be the default
 *
 * Measured against 9PSB's sandbox with the production credentials, a vend answers between 18s and
 * 45s — a DStv payment returned `200 "Payment Successful"` after **44.72s**, minutes after another
 * took 20.48s. Raising the global default to cover that would make a genuinely hung read hold the
 * customer for a minute and a half.
 *
 * ## Why it must exceed the SERVER's deadline, not merely the provider's latency
 *
 * The server gives a sandbox vend 60s (`PSB_VAS_SANDBOX_VEND_TIMEOUT_MS`). If the client gave up
 * first, the customer would see an unresolved payment for a purchase the server completed and
 * reported — the same defect as before, at the other end of the wire.
 *
 * The full chain, each inequality deliberate and asserted on both sides:
 *
 *     44.7s worst observed vend  <  60s server deadline  <  90s client bill budget
 */
export const BILL_REQUEST_TIMEOUT_MS = 90_000;
