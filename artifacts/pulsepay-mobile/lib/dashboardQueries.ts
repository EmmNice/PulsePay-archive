export interface DashboardQuerySpec {
  readonly key: readonly string[];
  readonly path: string;
  readonly staleTime: number;
  readonly persist: boolean;
  readonly liveIntervalMs: number;
  readonly prefetch: boolean;
}

export const DASHBOARD_QUERIES = {
  wallet: {
    key: ['wallet'],
    path: '/api/wallet',
    staleTime: 5_000,
    persist: true,
    prefetch: true,
    liveIntervalMs: 5_000,
  },
  transactions: {
    key: ['transactions'],
    path: '/api/transactions',
    staleTime: 15_000,
    persist: true,
    prefetch: true,
    liveIntervalMs: 15_000,
  },
  onboardingStatus: {
    key: ['onboarding-status'],
    path: '/api/onboarding/status',
    staleTime: 60_000,
    persist: true,
    prefetch: true,
    liveIntervalMs: 0,
  },
  virtualAccount: {
    key: ['virtual-account'],
    path: '/api/virtual-account',
    staleTime: 10 * 60_000,
    persist: true,
    prefetch: true,
    liveIntervalMs: 0,
  },
  banners: {
    key: ['active-banners', 'home'],
    path: '/api/marketing/active-banners?placement=home',
    staleTime: 60_000,
    persist: false,
    prefetch: true,
    liveIntervalMs: 0,
  },
  unreadCount: {
    key: ['notifications-unread-count'],
    path: '/api/notifications/unread-count',
    staleTime: 30_000,
    persist: false,
    prefetch: false,
    liveIntervalMs: 30_000,
  },
  supportCategories: {
    key: ['support', 'categories'],
    path: '/api/support/categories',
    staleTime: 60 * 60_000,
    persist: true,
    prefetch: false,
    liveIntervalMs: 0,
  },
} as const satisfies Record<string, DashboardQuerySpec>;

export type DashboardQueryName = keyof typeof DASHBOARD_QUERIES;

export const PREFETCH_SPECS: readonly DashboardQuerySpec[] = Object.values(
  DASHBOARD_QUERIES,
).filter((q) => q.prefetch);

export const PERSISTED_KEYS: ReadonlySet<string> = new Set(
  Object.values(DASHBOARD_QUERIES)
    .filter((q) => q.persist)
    .map((q) => q.key.join('/')),
);

export function isPersistableKey(key: readonly unknown[] | undefined): boolean {
  if (!Array.isArray(key) || key.length === 0) return false;
  if (!key.every((part) => typeof part === 'string')) return false;
  return PERSISTED_KEYS.has((key as readonly string[]).join('/'));
}

export const SUPPORT_CATEGORIES = DASHBOARD_QUERIES.supportCategories;

export function bannerQuerySpec(placement: 'home' | 'support'): {
  key: readonly [string, string];
  path: string;
  staleTime: number;
  retry: false;
} {
  return {
    key: ['active-banners', placement] as const,
    path: `/api/marketing/active-banners?placement=${placement}`,
    staleTime: 60_000,
    retry: false,
  };
}
