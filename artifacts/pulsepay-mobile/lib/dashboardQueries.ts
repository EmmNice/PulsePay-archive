/**
 * What the dashboard asks for, declared once.
 *
 * ## Why this exists
 *
 * The reported symptom was "components load sequentially in pieces, leaving empty black
 * boxes for several seconds". The obvious reading is that the requests are serial — but
 * they were not. Five of the dashboard's six queries carry no `enabled` gate at all, so
 * React Query already fires them concurrently the moment the screen mounts. Wrapping them
 * in `Promise.all` would have changed nothing.
 *
 * The actual causes were three, and none of them is request concurrency:
 *
 *  1. **The screen mounts too late.** `app/index.tsx` renders `<Redirect href="/(tabs)"/>`
 *     only after `/api/auth/me` resolves, so all six requests start from zero *after* the
 *     auth round trip — while `LaunchReveal` has already been holding the screen for well
 *     over a second doing nothing. That idle time is free and was being wasted.
 *  2. **The cache is empty on every cold start.** Nothing was persisted, so there was never
 *     anything to paint before the network answered.
 *  3. **Four independent `isLoading` branches** resolving at four different times, which is
 *     literally what "in pieces" means.
 *
 * This module fixes (1) and enables (2) by making the dashboard's data requirements a
 * declared list rather than something scattered across a screen and two hooks. The same list
 * is used to warm the cache during the reveal (`prefetchDashboard`) and to build the screen's
 * own queries, so a query the screen needs can never be one the prefetcher forgot.
 *
 * ## Why it is pure
 *
 * No `react-native` import, directly or transitively — in particular it does NOT import
 * `lib/api.ts`, which reaches `Platform` and defeats the Vitest transform. It declares
 * *policy* (keys, paths, staleness, what may be written to disk) and the impure edges supply
 * the fetcher. That is what makes the policy testable, and the policy is the part with rules
 * in it.
 */

/** A dashboard data requirement. `path` is relative to the API base. */
export interface DashboardQuerySpec {
  /** The React Query key. Must match what the screen's own hook uses, exactly. */
  readonly key: readonly string[];
  readonly path: string;
  /** How long a fetched value is considered fresh. */
  readonly staleTime: number;
  /**
   * Whether this may be written to disk and re-hydrated on the next cold start.
   *
   * Not everything should be. See `PERSISTED_KEYS` for the rule.
   */
  readonly persist: boolean;
  /**
   * Whether to warm this during the launch reveal.
   *
   * Everything the FIRST viewport needs, and nothing else. The reveal is roughly two
   * seconds of otherwise-idle time, not a licence to prefetch the whole app — each request
   * competes with the others for a Nigerian mobile connection.
   */
  readonly prefetch: boolean;
}

/**
 * Every query behind the dashboard's first screenful.
 *
 * `virtualAccount` used to be gated on `onboardingStatus` resolving first
 * (`enabled: provisioned`), which made the account number on the balance card the end of a
 * THREE-hop serial chain: `/api/auth/me` → `/api/onboarding/status` → `/api/virtual-account`.
 * That was the one genuine waterfall on this screen, and it is why the number arrived last,
 * appearing inside a card that had already rendered. Both are now fetched together; see
 * `hooks/useAccountNumber.ts` for why tolerating a 404 is cheaper than serialising.
 */
export const DASHBOARD_QUERIES = {
  wallet: {
    key: ['wallet'],
    path: '/api/wallet',
    staleTime: 30_000,
    persist: true,
    prefetch: true,
  },
  transactions: {
    key: ['transactions'],
    path: '/api/transactions',
    staleTime: 30_000,
    persist: true,
    prefetch: true,
  },
  onboardingStatus: {
    key: ['onboarding-status'],
    path: '/api/onboarding/status',
    staleTime: 60_000,
    persist: true,
    prefetch: true,
  },
  virtualAccount: {
    key: ['virtual-account'],
    path: '/api/virtual-account',
    staleTime: 10 * 60_000,
    persist: true,
    prefetch: true,
  },
  /*
   * Marketing. Prefetched because it occupies real estate ABOVE the fold and its late
   * arrival was injecting 150px into a laid-out screen — but deliberately NOT persisted: a
   * campaign that ended overnight must not paint from yesterday's disk snapshot.
   */
  banners: {
    key: ['active-banners', 'home'],
    path: '/api/marketing/active-banners?placement=home',
    staleTime: 60_000,
    persist: false,
    prefetch: true,
  },
  /*
   * The bell badge. Not prefetched and not persisted: it is a single digit in the corner,
   * it changes constantly, and a stale count is worse than a late one. Letting it arrive
   * whenever it arrives costs nothing, because it has no layout of its own to shift.
   */
  unreadCount: {
    key: ['notifications-unread-count'],
    path: '/api/notifications/unread-count',
    staleTime: 30_000,
    persist: false,
    prefetch: false,
  },
  /*
   * ── The support taxonomy: persisted, NOT prefetched ────────────────────────
   *
   * The nine categories and ~45 issues behind Help & support. Both `app/support/index.tsx` and
   * `app/support/create.tsx` already request it under this exact key with a one-hour staleTime —
   * but that cache is in memory only, so it died with the process. Every cold start therefore
   * opened the support screen on a spinner and waited for the network, which on a poor connection
   * is the "slow secondary screen" that was reported. The data had been fetched dozens of times
   * and never once survived a restart.
   *
   * Persisting is honest here in a way it is not for the banners above. This is a reference list,
   * not a claim about the customer's money or a campaign that can end overnight: a category list
   * from this morning is still true, and the immediate revalidation picks up a new one within a
   * frame or two. The worst case is that a category added in the last twelve hours is missing from
   * the very first paint of one screen.
   *
   * Deliberately NOT prefetched. The launch reveal is about two seconds of idle time on a mobile
   * connection, and it belongs to the first viewport — spending part of it on a screen most
   * customers will not open today would slow down the one they will. Persist and prefetch are
   * separate flags precisely so this combination is expressible.
   */
  supportCategories: {
    key: ['support', 'categories'],
    path: '/api/support/categories',
    staleTime: 60 * 60_000,
    persist: true,
    prefetch: false,
  },
} as const satisfies Record<string, DashboardQuerySpec>;

export type DashboardQueryName = keyof typeof DASHBOARD_QUERIES;

/** The specs to warm during the launch reveal, in no particular order — they run together. */
export const PREFETCH_SPECS: readonly DashboardQuerySpec[] = Object.values(
  DASHBOARD_QUERIES,
).filter((q) => q.prefetch);

/**
 * Keys that may be written to disk, as `key.join('/')` strings.
 *
 * ## The rule
 *
 * A key may persist when a value that is minutes old is still USEFUL and still HONEST to
 * show while a fresh one is on its way. A balance qualifies — every banking app shows the
 * last known figure and revalidates — provided the screen says it is doing so, which is why
 * `BalanceCard` takes a `stale` flag rather than just a number.
 *
 * A key must NOT persist when a stale value is actively misleading: an ended marketing
 * campaign, an unread count. Those are cheap to refetch and expensive to get wrong.
 *
 * ## And why persistence is dangerous here specifically
 *
 * `lib/queryClient.ts` documents a cross-customer leak: the QueryClient is a module
 * singleton, so without an explicit wipe at the auth boundary customer A's account number
 * could render to customer B on a shared handset. Writing that cache to DISK makes the same
 * mistake survive a process restart, which is strictly worse.
 *
 * Two independent defences, both required — see `lib/queryPersistence.ts`:
 *   1. the snapshot records the user id it was written for, and is refused on read if it
 *      does not match the customer signing in;
 *   2. the snapshot is DELETED by `clearQueryCacheForAuthChange`, on sign-in and sign-out.
 */
export const PERSISTED_KEYS: ReadonlySet<string> = new Set(
  Object.values(DASHBOARD_QUERIES)
    .filter((q) => q.persist)
    .map((q) => q.key.join('/')),
);

/**
 * Whether a cache entry may be written to disk.
 *
 * Defaults to NO for anything not named above. A new query becomes persistable by a
 * deliberate edit here, never by existing — which is the safe direction when the failure
 * mode is showing one customer another customer's money.
 */
export function isPersistableKey(key: readonly unknown[] | undefined): boolean {
  if (!Array.isArray(key) || key.length === 0) return false;
  if (!key.every((part) => typeof part === 'string')) return false;
  return PERSISTED_KEYS.has((key as readonly string[]).join('/'));
}


/**
 * The support taxonomy spec, named for the two screens that read it.
 *
 * Exported separately so `app/support/index.tsx` and `app/support/create.tsx` do not reach into a
 * constant called DASHBOARD_QUERIES for something that is not on the dashboard. The list outgrew
 * its name once `persist` and `prefetch` became independent — this is the first entry that is
 * persisted without being prefetched.
 */
export const SUPPORT_CATEGORIES = DASHBOARD_QUERIES.supportCategories;
