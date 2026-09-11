/**
 * The pull-to-refresh spinner belongs to the PULL. Nothing else may turn it on.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported: *"the PulsePay app is refreshing automatically — I thought I told you background
 * refresh"*, with a screenshot of the Home screen mid-spin.
 *
 * The background refresh itself was working exactly as asked. Every mounted query re-reads the
 * server every 15 seconds, react-query keeps the previous data on screen and swaps it only when the
 * new response lands, so no list empties and nothing scrolls. That part was invisible.
 *
 * What was visible was the SPINNER. Seven screens wrote:
 *
 *     <RefreshControl refreshing={someQuery.isRefetching} onRefresh={refetch} />
 *
 * and `isRefetching` is true for *any* refetch of an already-loaded query — the 15-second timer, a
 * screen refocus, a cache invalidation after a transfer, and the customer's own pull, with no way to
 * tell them apart. So the platform's own polling drove the platform's own progress indicator, and the
 * app announced every poll with the one animation whose entire meaning is "you asked me to reload".
 * A customer watching that does not see a fast app; they see an app doing something they did not ask
 * for, every fifteen seconds, while they are reading.
 *
 * The Home screen had already been written the right way — local state, set around an awaited
 * refetch — but as inline boilerplate, which is why six other screens did not copy it. This is that
 * pattern as one function, so there is a single place the property holds and a single place to read
 * about it.
 *
 * ## Why not `isRefetching && !isPolling`, or a fetch-meta flag
 *
 * Because there is no such signal, and inventing one means tracking `fetchMeta` across react-query
 * internals to reverse-engineer the CAUSE of a fetch. The cause is already known at the only place
 * that matters: the `onRefresh` callback. A flag owned by the gesture cannot be wrong about the
 * gesture, and it keeps working if the polling interval, the invalidation rules or the query keys
 * change underneath it.
 *
 * ## What this deliberately does NOT do
 *
 * It does not touch the polling. The data still refreshes every 15 seconds on every screen; the
 * customer simply is not told. That was the request — *"users shouldn't know so that it won't look
 * frustrating"* — and suppressing the poll to quiet the spinner would have traded a visible symptom
 * for a stale balance.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface ManualRefresh {
  /** Pass to `RefreshControl.refreshing`. True only between a customer's pull and its completion. */
  refreshing: boolean;
  /** Pass to `RefreshControl.onRefresh`. */
  onRefresh: () => void;
}

/**
 * A refresh indicator that only the customer can start.
 *
 * @param refetch one or more query refetchers. All are run in parallel and the spinner stays up
 *   until the last settles — a screen whose two halves come from two requests should not stop
 *   spinning while half of it is still arriving.
 */
export function useManualRefresh(...refetch: Array<() => Promise<unknown>>): ManualRefresh {
  const [refreshing, setRefreshing] = useState(false);

  /*
   * The refetchers go through a ref rather than into the callback's dependency array.
   *
   * react-query returns a new `refetch` identity on some renders, so a dependency array would
   * rebuild `onRefresh` mid-gesture — and `RefreshControl` captures the handler it was given. The ref
   * is written on every render, so the callback always calls the current functions while keeping one
   * stable identity for the lifetime of the screen.
   */
  const latest = useRef(refetch);
  latest.current = refetch;

  /*
   * Unmount guard. A customer can pull and immediately navigate away, and the request outlives the
   * screen — `setRefreshing(false)` on a gone component is a state update nobody will ever read.
   */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    /*
     * `allSettled`, not `all`. With `all` a single failing request would reject and leave the
     * spinner up for ever, which is worse than the failure it is reporting: the screen looks hung.
     * Each query renders its own error state; this only has to decide when the gesture is over.
     */
    void Promise.allSettled(latest.current.map((fn) => fn())).then(() => {
      if (mounted.current) setRefreshing(false);
    });
  }, []);

  return { refreshing, onRefresh };
}
