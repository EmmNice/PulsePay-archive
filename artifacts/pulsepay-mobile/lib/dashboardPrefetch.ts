/**
 * Warming the dashboard while the launch animation is still on screen.
 *
 * ## The idle window nobody was using
 *
 * `LaunchReveal` holds the screen for at least ~1.9s (its hand-off cannot start before
 * `FULL.handoff.start` and then cross-fades for 300ms), and it waits for `authResolved`
 * before lifting. Meanwhile `app/index.tsx` only renders `<Redirect href="/(tabs)"/>` after
 * `/api/auth/me` comes back — so the dashboard mounts, and its six requests begin, at the
 * moment the curtain is going up.
 *
 * That is the whole "components load in pieces" symptom. Not serial requests: a serial
 * *screen*. The requests were always concurrent with each other; they were just all starting
 * after the only quiet second the app gets.
 *
 * So: the instant `/api/auth/me` resolves and we know who the customer is, fire the
 * first-viewport queries into the shared cache. They run against the same `queryKey`s the
 * screen will ask for, so when it mounts a moment later React Query finds them already
 * resolved (or in flight, and dedupes) and paints in one pass.
 *
 * ## Why prefetchQuery and not fetchQuery
 *
 * `prefetchQuery` never throws and never rejects. This runs fire-and-forget on the auth path,
 * where an unhandled rejection would surface as a launch failure — and a warm cache is an
 * optimisation, so every single one of these is allowed to fail silently and let the screen
 * fetch it again the normal way.
 *
 * ## Why it does not await
 *
 * Callers must not block on this. Blocking sign-in on six optional requests would trade the
 * symptom for a worse one: a customer on a bad connection staring at the reveal until a
 * marketing banner times out.
 */
import type { QueryClient } from '@tanstack/react-query';

import { api } from './api';
import { PREFETCH_SPECS } from './dashboardQueries';

/**
 * Kick off every first-viewport query. Resolves when they have all settled, but callers are
 * expected to ignore the promise.
 *
 * Safe to call more than once: React Query dedupes an in-flight fetch for the same key, and a
 * key already fresh within its `staleTime` is skipped entirely.
 */
export async function prefetchDashboard(queryClient: QueryClient): Promise<void> {
  await Promise.all(
    PREFETCH_SPECS.map((spec) =>
      queryClient
        .prefetchQuery({
          queryKey: [...spec.key],
          queryFn: () => api.get(spec.path),
          staleTime: spec.staleTime,
          /*
           * No retry while warming. A failed prefetch costs nothing — the screen will ask
           * again on mount — and retrying here would keep a doomed request competing for
           * bandwidth with the ones that are going to succeed.
           */
          retry: false,
        })
        /*
         * Belt and braces. `prefetchQuery` is documented not to reject, and this runs on the
         * launch path where being wrong about that is expensive.
         */
        .catch(() => {}),
    ),
  );
}
