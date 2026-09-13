/**
 * When has the customer LEFT a screen? The pure half of `hooks/useScreenInstance`.
 *
 * ## Why this is its own module
 *
 * The hook imports `usePathname` from `expo-router`, and importing that package into a test drags
 * `expo-router/src/layouts/Stack.tsx` through a transform that rejects JSX — the suite fails to parse
 * before a single assertion runs. `lib/finThreadPolicy.ts` is split from `lib/finThreadReset.ts` for
 * exactly this reason, and its test docblock says so.
 *
 * So the decision lives here with no imports at all, and the hook is the thin part that reads the
 * router. The interesting logic is the part that is testable, which is the right way round: the
 * awkward cases below have already caused one real bug and nearly caused another.
 */

/**
 * Is this path inside the section?
 *
 * Prefix-matched on a path SEGMENT boundary, so `/cards` matches `/cards` and `/cards/1` but not
 * `/cards-archive`. A substring match would make an unrelated route look like part of the section,
 * which suppresses its reset for ever — and the unrelated route would never reset either.
 */
/**
 * The transactions section: the list and the one screen you open FROM it.
 *
 * ## Why this exists
 *
 * Reported: "when I am scrolling through receipts and I tap a receipt to view it, after viewing, the
 * list automatically takes me to the top — that's another stress for someone looking for a particular
 * receipt."
 *
 * `/transaction-detail` is not a sub-path of `/transactions`, so the boundary rule below correctly
 * said the customer had LEFT the transactions section when they opened a receipt — and the remount key
 * discarded the list. Coming back rebuilt it from scratch, losing the scroll position **and** the
 * month, search and category filters. Somebody scrolling back through months to find one payment had
 * to start over after every receipt they checked.
 *
 * Opening a detail from a list is navigating DEEPER, not leaving — exactly the case the `/cards` →
 * `/card-detail` note below describes. Listing both routes here is the same remedy.
 *
 * Used by the LIST only. `transaction-detail` keeps its own single-route key on purpose, so that
 * opening receipt A, going back, and opening receipt B still mounts a fresh detail screen rather than
 * reusing A's state. The list must survive the round trip; the detail must not.
 */
export const TRANSACTIONS_SECTION_ROUTES = ['/transactions', '/transaction-detail'] as const;

/**
 * The subscriptions section, for the same reason: `/subscriptions` → `/subscription-detail` is a push
 * into the section, not a departure from it. Same asymmetry — the list uses this, the detail keeps its
 * own key.
 */
export const SUBSCRIPTIONS_SECTION_ROUTES = ['/subscriptions', '/subscription-detail'] as const;

export function isInsideScreen(prefixes: readonly string[], path: string): boolean {
  const clean = path.split('?')[0]!.replace(/\/+$/, '') || '/';
  return prefixes.some((prefix) => {
    const p = prefix.replace(/\/+$/, '') || '/';
    /*
     * `/` is the Home tab and matches ONLY itself.
     *
     * Without this branch the boundary rule below reduces to `clean.startsWith('/')`, which is true of
     * every route in the app — so Home would count as "inside" everywhere and would never reset, and
     * neither would anything else registered under `/`. A prefix that silently matches everything is
     * the worst failure available here, because the feature looks switched on.
     */
    if (p === '/') return clean === '/';
    if (clean === p) return true;
    return clean.startsWith(`${p}/`);
  });
}

/**
 * Has the customer left the section, given where they were and where they are now?
 *
 * The awkward cases are the point:
 *
 *   - `/cards` → `/card-detail` is NOT leaving, when both are listed. The card section spans three
 *     routes, and treating a push as a departure is the defect `CardSessionContext` exists to fix:
 *     those two modals are siblings of the `(tabs)` navigator, so opening a card blurs the Cards tab.
 *   - Arriving is not leaving. A screen being navigated TO is mounting anyway; incrementing there
 *     would discard the instance just created, doubling every mount.
 *   - `null` for `previous` is the first render. Nothing has been left yet, and incrementing would
 *     remount every screen on mount, for ever.
 */
export function hasLeftScreen(
  prefixes: readonly string[],
  previous: string | null,
  next: string,
): boolean {
  if (previous === null) return false;
  return isInsideScreen(prefixes, previous) && !isInsideScreen(prefixes, next);
}
