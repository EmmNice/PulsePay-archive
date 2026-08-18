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
  '/vaults': '/(tabs)/more',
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
