/**
 * lib/apiBase.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Where the API lives — and nothing else.
 *
 * ## Why this is its own module
 *
 * It was a one-line export at the top of `lib/api.ts`, which also imports `react-native`,
 * `expo-secure-store` and the request-signing helpers. Anything that wants only the base URL
 * therefore had to drag the entire native surface in with it.
 *
 * That is not merely untidy — it makes those consumers untestable. This project's Vitest
 * setup cannot parse `react-native`'s own entry point, because it ships Flow syntax
 * (`import typeof * as ...`) that Rollup rejects. So a module importing `lib/api.ts` cannot
 * be unit-tested at all, and the crash reporter is exactly the module where that matters
 * most: it runs when the app is already failing, so it needs *more* test coverage than
 * average, not less.
 *
 * `lib/api.ts` re-exports this, so every existing `import { API_BASE } from '@/lib/api'`
 * keeps working and there is still only one definition.
 */

/**
 * The API origin.
 *
 * `EXPO_PUBLIC_API_URL` is inlined at build time by Expo, so this is a constant in a built
 * app rather than a runtime lookup. The production default is deliberate: a release build
 * with the variable unset should reach the real API rather than fail in a way that only
 * appears after shipping.
 */
export const API_BASE =
  process.env.EXPO_PUBLIC_API_URL || 'https://pulsepay.com.ng';
