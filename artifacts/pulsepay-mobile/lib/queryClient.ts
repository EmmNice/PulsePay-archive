import { QueryClient } from '@tanstack/react-query';

/**
 * The app's single QueryClient.
 *
 * ## Why this is its own module
 *
 * It used to be constructed inline in `app/_layout.tsx`, which meant nothing outside
 * that file could reach it — and `AuthContext` did not import `@tanstack/react-query`
 * at all. So `logout()` could not clear the cache, and did not.
 *
 * That was a cross-customer data leak, not a tidiness problem. The client is a
 * module-level singleton that lives for the whole JS context, so it survives every
 * navigation and every auth transition. With `gcTime` at its 5-minute default and
 * `['virtual-account']` carrying a 10-minute `staleTime`:
 *
 *   1. customer A signs in; the balance card caches A's account number and bank
 *   2. A signs out — the cache is untouched, only `user` is set to null
 *   3. customer B signs in on the same handset within five minutes
 *   4. the balance card remounts, finds a still-fresh entry, and renders **A's account
 *      number to B with no refetch at all**
 *
 * The same mechanism is how a retired provider's account survives being migrated away
 * from: the server starts returning the correct 9PSB account, and a long-lived app
 * session keeps showing the old Wema one from cache.
 *
 * `['wallet']`, `['transactions']` and `['notifications']` leak by the same route.
 *
 * Exported as a singleton rather than created per-render on purpose — the fix is to
 * CLEAR it at the auth boundary (see `clearQueryCacheForAuthChange`), not to have two
 * of them.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      retry: 1,
    },
  },
});

/**
 * Drop every cached response at an authentication boundary.
 *
 * Called on sign-out AND on sign-in. Sign-out alone is not enough: a crash, a killed
 * app, or a session that expires server-side can leave entries behind that the next
 * sign-in would read. Clearing on the way in as well means the first screen a customer
 * sees can only have been fetched as that customer.
 *
 * `clear()` removes the data and `cancelQueries()` stops anything already in flight
 * from writing the previous customer's response into the fresh cache — an in-flight
 * request started before logout would otherwise resolve afterwards and repopulate it.
 */
export async function clearQueryCacheForAuthChange(): Promise<void> {
  await queryClient.cancelQueries();
  queryClient.clear();
}
