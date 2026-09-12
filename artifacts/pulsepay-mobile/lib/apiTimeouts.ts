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


/**
 * The budget for the COLD-START session check — `GET /api/auth/me` inside `initAuth`.
 *
 * ## The blank screen this exists to bound
 *
 * `LaunchReveal` covers the launch window with the brand sequence, but it gives up waiting for auth
 * at a hard ceiling — `LAUNCH_AUTH_WAIT_CEILING_MS = 4000` in `@workspace/launch-sequence`, which
 * its own test pins at `> launchDurationMs('full')` and `<= 5000` and which must NOT be raised.
 * Past that it dissolves regardless, and what shows through is `app/index.tsx`'s `isLoading`
 * branch: a flat canvas in the launch colour, with no spinner (forbidden there by
 * `launchWiring.test.ts`) and, until this constant existed, no text either.
 *
 * `isLoading` only clears in `initAuth`'s `finally`. So with the ordinary 45s budget the ordering
 * was:
 *
 *     reveal hands off at 4s   ·   isLoading can persist to 45s   =   ~41s of nothing at all
 *
 * A customer on bad signal launched the app and looked at an empty screen for most of a minute.
 * Reduced-motion users got there ~3.4s sooner, because their reveal is shorter.
 *
 * ## The trade-off in choosing 12s
 *
 * This is not free. A restore that is SLOW BUT WOULD HAVE SUCCEEDED — a first connection on a
 * congested 3G cell — now aborts at 12s and lands on the retry screen instead of completing
 * silently. That is an acceptable trade for two reasons:
 *
 *   · a timeout is NOT a 401, so `shouldClearStoredSession` is false and `initAuth` KEEPS the
 *     session. The customer sees "Reconnecting…" and a Try again button, still signed in — not a
 *     password field. Nothing is lost but a tap.
 *   · 12s is already well past the point where a customer has concluded the app is broken. Holding
 *     them for another 33s does not convert into a successful launch often enough to be worth the
 *     40s of blankness it costs everybody else.
 *
 * Generous for a slow Nigerian 3G connection — measured DNS + TLS + round trip on a bad cell runs
 * 3-6s, so this leaves roughly double the headroom — and far below the 45s default.
 *
 * The ordering, deliberate and asserted in `lib/__tests__/launchSessionTimeout.test.ts`:
 *
 *     LAUNCH_AUTH_WAIT_CEILING_MS (4s)  <  LAUNCH_SESSION_CHECK_TIMEOUT_MS (12s)  <  DEFAULT_REQUEST_TIMEOUT_MS (45s)
 *
 * The first inequality is what makes the reveal, not this timeout, the thing that ends the brand
 * moment; the second is what makes this a tightening rather than a new, longer hang.
 */
export const LAUNCH_SESSION_CHECK_TIMEOUT_MS = 12_000;
