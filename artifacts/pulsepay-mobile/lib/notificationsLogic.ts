export type PushPermission = 'granted' | 'denied' | 'undetermined';

export interface PushStateInput {
  platformSupported: boolean;
  permission: PushPermission;
  canAskAgain: boolean;
  token: string | null;
}

export type PushState =
  | { enabled: true; token: string }
  | {
      enabled: false;
      reason: 'unsupported' | 'undetermined' | 'blocked' | 'denied' | 'no_token';
      canAskAgain: boolean;
    };

export function derivePushState(input: PushStateInput): PushState {
  if (!input.platformSupported) {
    return { enabled: false, reason: 'unsupported', canAskAgain: false };
  }

  if (input.permission === 'granted') {
    if (input.token) return { enabled: true, token: input.token };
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

export const NOTIFICATION_ROUTES: Readonly<Record<string, string>> = {
  '/': '/(tabs)',
  '/dashboard': '/(tabs)',
  '/cards': '/(tabs)/cards',
  '/transfer': '/(tabs)/transfer',
  '/bills': '/(tabs)/bills',
  '/fin': '/(tabs)/fin',
  '/money-ai': '/(tabs)/fin',
  '/vaults': '/vault',
  '/vault': '/vault',
  '/referrals': '/referrals',
  '/scheduled-transfers': '/scheduled-transfers',
  '/money-manager': '/money-manager',
  '/money-manager/bills': '/money-manager/bills',
  '/money-manager/budgets': '/money-manager/budgets',
  '/money-manager/analytics': '/money-manager/analytics',
  '/money-manager/salary': '/money-manager/salary',
  '/settings': '/settings',
  '/kyc': '/kyc',
  '/support': '/support',
  '/support/tickets': '/support/tickets',
};

export const NOTIFICATION_FALLBACK_ROUTE = '/(tabs)';

export function resolveNotificationRoute(data: unknown): string {
  if (!data || typeof data !== 'object') return NOTIFICATION_FALLBACK_ROUTE;

  const url = (data as Record<string, unknown>).url;
  if (typeof url !== 'string') return NOTIFICATION_FALLBACK_ROUTE;

  const normalised = url.replace(/\?.*$/, '').replace(/\/+$/, '') || '/';
  // A support case is the one route with an id in it. Only the reference shape is accepted.
  if (SUPPORT_CASE_PATH.test(normalised)) return normalised;
  return NOTIFICATION_ROUTES[normalised] ?? NOTIFICATION_FALLBACK_ROUTE;
}

const SUPPORT_CASE_PATH = /^\/support\/PP-\d{6}$/;
const CASE_REFERENCE = /\bPP-\d{6}\b/;

export type ChannelImportance = 'max' | 'high' | 'default' | 'low';

export interface AndroidChannel {
  id: string;
  name: string;
  importance: ChannelImportance;
  description: string;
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

export interface InboxNotification {
  id: number;
  title: string;
  body: string;
  type: string;
  isRead: boolean;
  createdAt: string;

  category?: string | null;
  iconType?: string | null;
  shortSummary?: string | null;
  imageUrl?: string | null;
  actionType?: string | null;
  actionTarget?: string | null;
  actionLabel?: string | null;
  broadcastId?: string | null;
}

export type NotificationCategory = 'financial' | 'security' | 'account' | 'product';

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

const CATEGORY_BY_SERVER_VALUE: Readonly<Record<string, NotificationCategory>> = {
  MONEY: 'financial',
  SECURITY: 'security',
  ACCOUNT: 'account',
  NEWS: 'product',
};

export function categoryForNotification(item: {
  category?: string | null;
  type?: string | null;
}): NotificationCategory {
  const fromServer = item.category ? CATEGORY_BY_SERVER_VALUE[item.category.toUpperCase()] : undefined;
  return fromServer ?? categorizeNotification(item.type);
}

export function summaryForNotification(item: InboxNotification): string {
  const summary = item.shortSummary?.trim();
  return summary && summary.length > 0 ? summary : item.body;
}

export function hasCallToAction(item: InboxNotification): boolean {
  if (!item.actionType || item.actionType === 'NONE') return false;
  return !!item.actionTarget?.trim() && !!item.actionLabel?.trim();
}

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
 * What the button under a notification does. The sender's own call to action wins. Otherwise a
 * support notice opens its case, and a notice whose type has a home screen opens that. Anything
 * else gets no button: the full message in the sheet is the whole notice.
 */
export function actionForNotification(
  item: InboxNotification,
): { label: string; kind: 'internal'; route: string } | { label: string; kind: 'external'; url: string } | null {
  const own = resolveCallToAction(item);
  if (own) return { label: item.actionLabel!.trim(), ...own };

  if ((item.type ?? '').toLowerCase() === 'support') {
    const reference = `${item.title} ${item.body}`.match(CASE_REFERENCE)?.[0];
    return reference
      ? { label: 'View case', kind: 'internal', route: `/support/${reference}` }
      : { label: 'Open support', kind: 'internal', route: '/support/tickets' };
  }
  const route = notificationRouteForType(item.type);
  if (route === NOTIFICATION_INBOX_FALLBACK_ROUTE) return null;
  return { label: 'Open', kind: 'internal', route };
}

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

export function unreadCount(items: readonly InboxNotification[]): number {
  return items.reduce((n, item) => (item.isRead ? n : n + 1), 0);
}

export const NOTIFICATION_CATEGORY_LABELS: Readonly<Record<NotificationCategory, string>> = {
  financial: 'Money',
  security: 'Security',
  account: 'Account',
  product: 'News',
};
