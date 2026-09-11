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
   * How often to re-ask while the dashboard is open and the app is in the FOREGROUND.
   *
   * `0` means "only on mount, focus and pull-to-refresh" — the previous behaviour for everything.
   *
   * ## Why this is per-query and not one global interval
   *
   * A live balance is what makes an app feel like a bank: money arriving should appear without the
   * customer doing anything. But "poll everything every five seconds" is how this product previously
   * acquired its single most expensive operation — the web client polled the full transaction list
   * every eight seconds against a table with no index to serve it.
   *
   * So the interval is set per query, according to what the request actually costs and how fast the
   * answer really changes:
   *
   *   wallet         one row, by primary key. The number people watch. Poll it fast.
   *   transactions   a paged scan plus two batched counterparty lookups. Poll it slower.
   *   everything else  not at all. An account number does not change; a campaign does not
   *                  change in five seconds; a stale unread badge is worse than a late one.
   *
   * Foreground-only, and only while this screen is focused — see the note on `refetchIntervalInBackground`
   * where these are consumed. A timer that keeps firing on a backgrounded phone spends a customer's
   * data allowance and our request budget to update a screen nobody is looking at.
   */
  readonly liveIntervalMs: number;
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
    /*
     * Five seconds, matching the live interval.
     *
     * A 30-second staleTime would make a 5-second poll a no-op for the first six ticks: React Query
     * serves fresh data from cache without asking. The two numbers have to agree or the interval is
     * decoration.
     */
    staleTime: 5_000,
    persist: true,
    prefetch: true,
    /*
     * The balance. One row, fetched by primary key, and the number a customer stares at while
     * waiting for money to land — so this is the one worth polling hard.
     */
    liveIntervalMs: 5_000,
  },
  transactions: {
    key: ['transactions'],
    path: '/api/transactions',
    staleTime: 15_000,
    persist: true,
    prefetch: true,
    /*
     * Fifteen seconds, NOT five.
     *
     * This is a paged keyset scan plus the two batched counterparty lookups the list now does. The
     * web client polling this every eight seconds was documented as the single most expensive thing
     * the product did. A credit arriving shows on the balance within five seconds either way; the
     * row behind it appearing ten seconds later is not a defect anybody can perceive.
     */
    liveIntervalMs: 15_000,
  },
  onboardingStatus: {
    key: ['onboarding-status'],
    path: '/api/onboarding/status',
    staleTime: 60_000,
    persist: true,
    prefetch: true,
    // Changes when a human reviews a document. Not on a timer.
    liveIntervalMs: 0,
  },
  virtualAccount: {
    key: ['virtual-account'],
    path: '/api/virtual-account',
    staleTime: 10 * 60_000,
    persist: true,
    prefetch: true,
    // An account number is issued once and never changes. Polling it would be pure waste.
    liveIntervalMs: 0,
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
    liveIntervalMs: 0,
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
    /*
     * The bell badge. Thirty seconds: it is a single digit with no layout of its own, so a late
     * update costs nothing, and polling it at the balance's rate would triple the dashboard's
     * request count for a number nobody is watching.
     */
    liveIntervalMs: 30_000,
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
    // A reference list. Refetched on mount, never on a timer.
    liveIntervalMs: 0,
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


/**
 * The banner query for a placement, as one spec both readers share.
 *
 * ## Why this is a function and not two constants
 *
 * `PromoBanner` is generic over its placement and builds its own key and path from it. The Home
 * screen ALSO runs the banner query itself — not to render anything, but so its paint gate can hold
 * the banner's 150px slot open in the skeleton under exactly the conditions `PromoBanner` will
 * reserve it under a moment later. Two readers of one cache entry, and if their key or their
 * `staleTime` ever disagreed there would be two entries: the screen would reserve space based on one
 * request while the component drew from another, and the layout shift the reservation exists to
 * prevent would come back with an extra request behind it.
 *
 * Home got away with a hand-written spec entry (`DASHBOARD_QUERIES.banners`, hardcoded to `home`)
 * because it has exactly one placement. The support screen needs the same treatment for `support`,
 * and a second hardcoded copy is how the first drift happens. So the shape is derived once, here.
 *
 * `retry: false` is part of the spec rather than a call-site choice: a banner is the least important
 * thing on any screen it appears on, and a retry would extend how long a paint gate waits for it.
 */
export function bannerQuerySpec(placement: 'home' | 'support'): {
  key: readonly [string, string];
  path: string;
  staleTime: number;
  retry: false;
} {
  return {
    key: ['active-banners', placement] as const,
    path: `/api/marketing/active-banners?placement=${placement}`,
    /*
     * A minute. Long enough that navigating between two screens that both show banners does not
     * re-request, short enough that a campaign switched off in admin disappears promptly.
     */
    staleTime: 60_000,
    retry: false,
  };
}
