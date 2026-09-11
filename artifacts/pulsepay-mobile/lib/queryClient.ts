import { QueryClient } from '@tanstack/react-query';

import { preferenceStore } from './secureStorage';
import {
  QUERY_SNAPSHOT_KEY,
  readSnapshot,
  serialiseSnapshot,
  snapshotAgeMs,
} from './queryPersistence';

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

      /*
       * ── QUIET BACKGROUND REFRESH ────────────────────────────────────────────
       *
       * Asked for directly: the app should keep itself current "every 15 seconds or the standard
       * seconds ... users shouldn't know so that it won't look frustrating".
       *
       * 15s is short enough that a balance or a case status is never visibly stale, and react-query
       * makes it genuinely invisible: a background refetch leaves the previous data on screen and
       * swaps it only once the new response lands, so nothing flashes, empties or scrolls. That is
       * the difference between this and a pull-to-refresh, which blanks the screen.
       *
       * `refetchIntervalInBackground` is deliberately FALSE (the default, stated here because it is
       * a decision): a phone in someone's pocket must not poll the API every 15 seconds for hours.
       * Polling runs only while a screen is actually mounted and the app is foregrounded, which is
       * also what keeps this off the battery and off a metered connection.
       *
       * `staleTime: 30s` above is longer than the interval on purpose and does not fight it: the
       * timer refetches regardless of staleness, while `staleTime` still suppresses the extra fetch
       * a remount or a refocus would otherwise trigger seconds after one just completed.
       */
      refetchInterval: 15 * 1000,
      refetchIntervalInBackground: false,
    },
  },
});

/* ────────────────────────────────────────────────────────────────────────────
 * Disk persistence
 *
 * Hand-rolled rather than `@tanstack/react-query-persist-client`, for one reason: the two
 * rules that matter here are not the ones a general persister enforces. This cache must be
 * refused when it belongs to a DIFFERENT CUSTOMER, and it must be deleted at every auth
 * boundary — see the leak documented at the top of this file, which persisting to disk would
 * otherwise let survive a process restart. Owning the read path is what makes that
 * checkable, and `lib/queryPersistence.ts` holds it as pure, tested policy.
 *
 * It also avoids adding a dependency for ~60 lines of JSON handling.
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * Load a previous session's dashboard data into the cache.
 *
 * Call with the id of the customer who has just been authenticated — never before that is
 * known, because the ownership check is the whole defence.
 *
 * Returns the age of the hydrated data in milliseconds, or null when nothing was hydrated.
 * The caller uses that to decide whether to disclose "last updated …"; a null must render as
 * no claim rather than as zero.
 */
export async function hydrateQueryCache(userId: string | number): Promise<number | null> {
  /*
   * Normalised to a string at the boundary. `User.id` is a number in this app's types but a
   * storage key is text, and comparing `3` to `"3"` with `!==` — which is exactly what the
   * ownership check does — would reject every snapshot and silently disable the feature.
   */
  const owner = String(userId ?? '');
  if (!owner) return null;
  try {
    const raw = await preferenceStore.get(QUERY_SNAPSHOT_KEY);
    const result = readSnapshot(raw, { userId: owner, now: Date.now() });
    if (!result.ok) {
      /*
       * Every rejection is ordinary: a first launch, an upgrade, a different customer, a
       * device left in a drawer. A snapshot we will not use is also one we should not keep.
       */
      if (result.reason !== 'absent') {
        await preferenceStore.remove(QUERY_SNAPSHOT_KEY).catch(() => {});
      }
      return null;
    }

    for (const entry of result.snapshot.entries) {
      /*
       * `updatedAt` preserves the ORIGINAL fetch time rather than stamping now.
       *
       * That is what makes the entry correctly stale on arrival, so React Query refetches it
       * immediately and the screen can say it is updating. Stamping it fresh would suppress
       * the refetch and leave a figure from this morning sitting there looking live — the
       * exact dishonesty this whole feature has to avoid.
       */
      queryClient.setQueryData([...entry.key], entry.data, {
        updatedAt: entry.dataUpdatedAt,
      });
    }
    return snapshotAgeMs(result.snapshot, Date.now());
  } catch {
    // A cache we cannot read is a slower launch, nothing more.
    return null;
  }
}

/**
 * Write the persistable part of the cache to disk.
 *
 * Called on backgrounding rather than on every mutation: the point is to have something ready
 * for the NEXT launch, and the moment the app leaves the foreground is both the last useful
 * opportunity and the cheapest time to spend on a serialise.
 */
export async function saveQueryCache(userId: string | number): Promise<void> {
  // Same normalisation as `hydrateQueryCache` — the two must agree or nothing ever matches.
  const owner = String(userId ?? '');
  if (!owner) return;
  try {
    const entries = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => ({
        key: q.queryKey as readonly unknown[],
        data: q.state.data,
        dataUpdatedAt: q.state.dataUpdatedAt,
      }));

    const payload = serialiseSnapshot({ userId: owner, savedAt: Date.now(), entries });
    /*
     * Null means "nothing worth writing" — and it deliberately does NOT clear the existing
     * snapshot. Overwriting a useful cache with an empty one, in the instant after a cache
     * clear, would turn this feature against itself.
     */
    if (payload) await preferenceStore.set(QUERY_SNAPSHOT_KEY, payload);
  } catch {
    // Best effort. A snapshot we failed to write costs the next launch its head start.
  }
}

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
  /*
   * The DISK copy too, and this is the load-bearing half now that one exists.
   *
   * `clear()` empties a cache that dies with the JS context anyway. The snapshot outlives the
   * process, so a wipe that stopped at memory would leave customer A's balance and account
   * number on disk for customer B's next launch — the leak in this file's docblock, made
   * permanent. The ownership check in `readSnapshot` is what keeps a failure here harmless,
   * but the deletion is the mechanism and it belongs exactly at this boundary.
   */
  await preferenceStore.remove(QUERY_SNAPSHOT_KEY).catch(() => {});
}
