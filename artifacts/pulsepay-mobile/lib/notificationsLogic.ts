/**
 * Notification decisions, free of React Native and expo-notifications imports so
 * they are testable.
 *
 * Same reason as `lib/facialLogic.ts` and `lib/kycLogic.ts`: the wiring in
 * `lib/notifications.ts` reaches for `react-native`, whose published source is
 * Flow-typed and cannot be parsed by the test runner's transform, so anything
 * importing it becomes untestable.
 */

/** What the OS reports about the notification permission. */
export type PushPermission = 'granted' | 'denied' | 'undetermined';

export interface PushStateInput {
  /** False on web and in a simulator, where no push token can be issued. */
  platformSupported: boolean;
  permission: PushPermission;
  /** False once the OS will no longer show a prompt; only Settings can change it. */
  canAskAgain: boolean;
  /** The Expo push token, when one has actually been obtained. */
  token: string | null;
}

export type PushState =
  /** Permission granted AND a token in hand. Only this counts as on. */
  | { enabled: true; token: string }
  | {
      enabled: false;
      reason: 'unsupported' | 'undetermined' | 'blocked' | 'denied' | 'no_token';
      /** Whether asking again can still produce a prompt. */
      canAskAgain: boolean;
    };

/**
 * Whether push is genuinely on, and if not, precisely why.
 *
 * ## Granted is not the same as working
 *
 * `settings.tsx` carries a warning against "inert toggles that overstate
 * protection", written about the biometric switch. The same trap is sharper here,
 * because there are two independent things to get right: the customer has to permit
 * notifications, and the device has to have been issued a token. Either can hold
 * without the other — permission granted on a simulator yields no token, and a
 * cached token means nothing once permission has been revoked in Settings.
 *
 * So `enabled` requires both. A toggle reading On while the server has no way to
 * reach the device is worse than one reading Off, because a customer who believes
 * they will be told about a debit stops checking.
 *
 * `blocked` is kept apart from `denied` for the same reason `lib/facialLogic.ts`
 * separates `blocked` from `failed`: the remedy differs. `denied` can be retried
 * in-app; `blocked` cannot, and offering a button that silently does nothing wastes
 * the tap. Only `blocked` should send someone to system settings.
 */
export function derivePushState(input: PushStateInput): PushState {
  if (!input.platformSupported) {
    return { enabled: false, reason: 'unsupported', canAskAgain: false };
  }

  if (input.permission === 'granted') {
    if (input.token) return { enabled: true, token: input.token };
    // Permission without a token: normal on a simulator, and a real failure on a
    // device. Either way the server cannot reach us, so this is not "on".
    return { enabled: false, reason: 'no_token', canAskAgain: false };
  }

  if (input.permission === 'undetermined') {
    return { enabled: false, reason: 'undetermined', canAskAgain: input.canAskAgain };
  }

  return {
    enabled: false,
    reason: input.canAskAgain ? 'denied' : 'blocked',
    canAskAgain: input.canAskAgain,
  };
}

/** A one-line explanation of a push state, for the settings row. */
export function describePushState(state: PushState): string {
  if (state.enabled) return 'On for this device';
  switch (state.reason) {
    case 'unsupported':
      return 'Not available on this device';
    case 'undetermined':
      return 'Off — tap to allow';
    case 'denied':
      return 'Off — tap to allow';
    case 'blocked':
      return 'Blocked in system settings';
    case 'no_token':
      return 'Allowed, but this device could not be registered';
  }
}

/**
 * Where a tapped notification should land, keyed by the `url` the server sends.
 *
 * The keys are the paths the backend already uses in its Web Push payloads — the
 * card-spend notification sends `url: "/cards"` — so one server payload drives both
 * clients. The values are Expo Router paths in this app, which are not the same
 * strings: the tabs live under a `(tabs)` group.
 *
 * ## Why this is an allowlist and not a cast
 *
 * `router.push(data.url)` would be the short version, and it would mean whatever
 * can publish a notification chooses which screen opens. That is not a hypothetical
 * trust boundary: a push payload arrives from the network, through a third-party
 * push service, and lands on a screen behind the app lock. An allowlist makes the
 * worst case a notification that opens the dashboard.
 *
 * Every value here is asserted against the real file routes in the tests, because
 * a route that does not exist is a runtime crash — the same failure
 * `lib/__tests__/routes.test.ts` exists to catch for `router.push` call sites,
 * which cannot see this table.
 */
export const NOTIFICATION_ROUTES: Readonly<Record<string, string>> = {
  '/': '/(tabs)',
  '/dashboard': '/(tabs)',
  '/cards': '/(tabs)/cards',
  '/transfer': '/(tabs)/transfer',
  '/bills': '/(tabs)/bills',
  /*
   * Fin. Two keys for one destination: `/fin` is what web uses and what Fin's own
   * proactive notifications will carry, and `/money-ai` is the path Fin lived at before
   * it became a tab. Notifications already delivered to a phone cannot be rewritten, so
   * dropping the old key would strand every one of them on the dashboard.
   */
  '/fin': '/(tabs)/fin',
  '/money-ai': '/(tabs)/fin',
  /*
   * `/vaults` used to land on the Services tab, because that was the only screen that rendered
   * vaults at all. A vault notification — "your withdrawal is on its way", "your vault matured" —
   * therefore dropped the customer on a settings menu and left them to find it.
   *
   * Kept as an alias rather than renamed: notifications already delivered to a phone cannot be
   * rewritten, so this key has to keep resolving.
   */
  '/vaults': '/vault',
  '/vault': '/vault',
  '/referrals': '/referrals',
  '/settings': '/settings',
  '/kyc': '/kyc',
};

/** Where an unrecognised or absent target lands. */
export const NOTIFICATION_FALLBACK_ROUTE = '/(tabs)';

/**
 * The route for a notification's data payload.
 *
 * Returns the fallback rather than null for anything unrecognised: a tap that opens
 * nothing reads as the app being broken, and the dashboard is a safe destination.
 */
export function resolveNotificationRoute(data: unknown): string {
  if (!data || typeof data !== 'object') return NOTIFICATION_FALLBACK_ROUTE;

  const url = (data as Record<string, unknown>).url;
  if (typeof url !== 'string') return NOTIFICATION_FALLBACK_ROUTE;

  // Compare without a query string or trailing slash so "/cards?x=1" still matches.
  const normalised = url.replace(/\?.*$/, '').replace(/\/+$/, '') || '/';
  return NOTIFICATION_ROUTES[normalised] ?? NOTIFICATION_FALLBACK_ROUTE;
}

/**
 * Android notification channels, as data.
 *
 * Android 8 and later ignores per-notification importance entirely: a channel owns
 * it, and a channel's importance cannot be raised after it is created. So a channel
 * created with the wrong importance stays wrong for the life of the install, and the
 * only recovery is a new channel id. Getting these right the first time matters more
 * than it looks.
 *
 * `transactions` is separate from `general` so a customer can silence marketing
 * without silencing the notification that money left their account — Android exposes
 * per-channel toggles, and a single channel would make that all-or-nothing.
 *
 * Importance is expressed as a string here and mapped to the expo-notifications
 * enum in `lib/notifications.ts`, so this module stays free of that import.
 */
export type ChannelImportance = 'max' | 'high' | 'default' | 'low';

export interface AndroidChannel {
  id: string;
  name: string;
  importance: ChannelImportance;
  description: string;
  /** Vibration is why VIBRATE is declared in app.json. */
  vibrate: boolean;
}

export const TRANSACTION_CHANNEL_ID = 'transactions';

export const ANDROID_CHANNELS: readonly AndroidChannel[] = [
  {
    id: TRANSACTION_CHANNEL_ID,
    name: 'Transactions',
    importance: 'max',
    description:
      'Money entering or leaving your account, card spend, and transfers.',
    vibrate: true,
  },
  {
    id: 'security',
    name: 'Security',
    importance: 'max',
    description: 'Sign-ins, device changes, and limit or restriction changes.',
    vibrate: true,
  },
  {
    id: 'general',
    name: 'General',
    importance: 'default',
    description: 'Product news, offers, and everything else.',
    vibrate: false,
  },
];


// ── In-app notification inbox ────────────────────────────────────────────────
//
// The list backed by GET /api/notifications. Distinct from the push types above:
// a push carries a `data.url` for routing (resolveNotificationRoute), whereas an
// in-app row carries a free-string `type` that has to be mapped to a category and a
// destination. The backend caps the list at 50, newest first, and does not send an
// unread count — it is derived here.

/** One row from GET /api/notifications. `body`/`type` are non-null in the DB. */
export interface InboxNotification {
  id: number;
  title: string;
  body: string;
  type: string;
  isRead: boolean;
  createdAt: string;

  // ── Rich broadcast fields. Null on every transactional notification. ────────
  /**
   * MONEY | SECURITY | ACCOUNT | NEWS, decided by the server.
   *
   * Takes precedence over the `type` derivation below when present. It has to, because every
   * broadcast has `type: "info"` and `info` maps to `account` — so without a server-set
   * category a news announcement could never appear under the News tab.
   */
  category?: string | null;
  iconType?: string | null;
  /** One-line feed preview. Falls back to `body`. */
  shortSummary?: string | null;
  /** Banner, shown in the detail sheet only — never in the feed row. */
  imageUrl?: string | null;
  actionType?: string | null;
  actionTarget?: string | null;
  actionLabel?: string | null;
  broadcastId?: string | null;
}

export type NotificationCategory = 'financial' | 'security' | 'account' | 'product';

/**
 * Category for a notification `type`, mirroring the web Notifications page so the two
 * clients group the same events the same way. Unknown types fall to `account` — the
 * neutral bucket — rather than being dropped.
 */
const CATEGORY_BY_TYPE: Readonly<Record<string, NotificationCategory>> = {
  credit: 'financial',
  debit: 'financial',
  transfer: 'financial',
  topup: 'financial',
  funding: 'financial',
  wallet_funded: 'financial',
  card_funding: 'financial',
  card_spend: 'financial',
  airtime: 'financial',
  data: 'financial',
  electricity: 'financial',
  cable: 'financial',
  bill: 'financial',
  subscription: 'financial',

  security: 'security',
  pin: 'security',
  login: 'security',
  alert: 'security',

  kyc: 'account',
  info: 'account',
  success: 'account',
  warning: 'account',

  product: 'product',
  promo: 'product',
};

export function categorizeNotification(type: string | null | undefined): NotificationCategory {
  if (!type) return 'account';
  return CATEGORY_BY_TYPE[type.toLowerCase()] ?? 'account';
}

/**
 * The server's own category vocabulary, mapped onto the tabs this app already has.
 *
 * The two vocabularies differ because the tabs predate the column: the feed has always used
 * `financial`/`product` internally while showing "Money"/"News". Rather than rename the tabs —
 * which would touch the filter list, the labels and their tests — the server's value is
 * translated here.
 */
const CATEGORY_BY_SERVER_VALUE: Readonly<Record<string, NotificationCategory>> = {
  MONEY: 'financial',
  SECURITY: 'security',
  ACCOUNT: 'account',
  NEWS: 'product',
};

/**
 * Which tab a row belongs under.
 *
 * Prefers the server's `category` and falls back to deriving one from `type`. That order is the
 * point: every row written before the column existed has `category: null` and keeps its derived
 * tab exactly as today, while a broadcast can choose its own — which `type` alone made
 * impossible, since every broadcast is `info` and every `info` is `account`.
 */
export function categoryForNotification(item: {
  category?: string | null;
  type?: string | null;
}): NotificationCategory {
  const fromServer = item.category ? CATEGORY_BY_SERVER_VALUE[item.category.toUpperCase()] : undefined;
  return fromServer ?? categorizeNotification(item.type);
}

/** The feed row's one-line preview. */
export function summaryForNotification(item: InboxNotification): string {
  const summary = item.shortSummary?.trim();
  return summary && summary.length > 0 ? summary : item.body;
}

/**
 * Whether a row has a usable call-to-action.
 *
 * Requires BOTH a target and a label, because a target with no label renders no button and a
 * label with no target renders a button that does nothing. The server enforces the same pair;
 * this is the client refusing to render a half-configured one rather than trusting it.
 */
export function hasCallToAction(item: InboxNotification): boolean {
  if (!item.actionType || item.actionType === 'NONE') return false;
  return !!item.actionTarget?.trim() && !!item.actionLabel?.trim();
}

/**
 * Where a call-to-action goes, or null when it must not be followed.
 *
 * INTERNAL_ROUTE is resolved through `resolveNotificationRoute`, the SAME allowlist the push
 * tap handler uses. That is the security-relevant line here: `actionTarget` is an
 * admin-authored string, and handing it to `router.push` unchecked is a navigation injection —
 * a broadcast could deep-link customers into any screen in the app, including flows that assume
 * they were reached legitimately.
 *
 * EXTERNAL_URL must be https. An http link is downgraded rather than opened, because a
 * marketing link is exactly the kind of thing worth intercepting.
 */
export function resolveCallToAction(
  item: InboxNotification,
): { kind: 'internal'; route: string } | { kind: 'external'; url: string } | null {
  if (!hasCallToAction(item)) return null;
  const target = item.actionTarget!.trim();

  if (item.actionType === 'INTERNAL_ROUTE') {
    return { kind: 'internal', route: resolveNotificationRoute({ url: target }) };
  }
  if (item.actionType === 'EXTERNAL_URL') {
    if (!target.toLowerCase().startsWith('https://')) return null;
    return { kind: 'external', url: target };
  }
  return null;
}

/**
 * Where tapping a notification of this `type` should land.
 *
 * Every value is an existing Expo Router path — a route that does not exist is a
 * runtime crash, which is why `lib/__tests__/notificationsInbox.test.ts` asserts each
 * destination against the real file tree, the same guard `routes.test.ts` applies to
 * `router.push` call sites. Card events go to the cards tab, bill events to bills,
 * everything financial or unrecognised to the dashboard.
 */
const ROUTE_BY_TYPE: Readonly<Record<string, string>> = {
  card_spend: '/(tabs)/cards',
  card_funding: '/(tabs)/cards',
  airtime: '/(tabs)/bills',
  data: '/(tabs)/bills',
  electricity: '/(tabs)/bills',
  cable: '/(tabs)/bills',
  bill: '/(tabs)/bills',
  kyc: '/kyc',
  subscription: '/(tabs)/more',
};

export const NOTIFICATION_INBOX_FALLBACK_ROUTE = '/(tabs)';

export function notificationRouteForType(type: string | null | undefined): string {
  if (!type) return NOTIFICATION_INBOX_FALLBACK_ROUTE;
  return ROUTE_BY_TYPE[type.toLowerCase()] ?? NOTIFICATION_INBOX_FALLBACK_ROUTE;
}

/** Unread count, derived — the backend has no count endpoint. */
export function unreadCount(items: readonly InboxNotification[]): number {
  return items.reduce((n, item) => (item.isRead ? n : n + 1), 0);
}

export const NOTIFICATION_CATEGORY_LABELS: Readonly<Record<NotificationCategory, string>> = {
  financial: 'Money',
  security: 'Security',
  account: 'Account',
  product: 'News',
};
