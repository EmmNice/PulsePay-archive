import { api, ApiError } from '@/lib/api';
import {
  ANDROID_CHANNELS,
  derivePushState,
  type ChannelImportance,
  type PushPermission,
  type PushState,
} from '@/lib/notificationsLogic';

/**
 * expo-notifications wiring. Every decision lives in `lib/notificationsLogic.ts`;
 * this file only talks to the OS and the API.
 *
 * Imports are dynamic, matching `lib/appLock.ts`: a static `import` of
 * `react-native` or `expo-notifications` at module scope makes anything that
 * imports this file unloadable under the test transform, which is what pushed the
 * logic into a separate module in the first place.
 */

/**
 * Whether this platform can receive push at all.
 *
 * Only web is excluded here. A simulator also cannot be issued a token, but that is
 * left to token acquisition to discover rather than probed with expo-device: adding
 * a native module to detect it would be a dependency carried into every build to
 * answer a question the next call already answers, and `no_token` describes a
 * simulator accurately.
 */
async function isSupportedPlatform(): Promise<boolean> {
  const { Platform } = await import('react-native');
  return Platform.OS !== 'web';
}

function toExpoImportance(
  importance: ChannelImportance,
  Notifications: typeof import('expo-notifications'),
): number {
  const A = Notifications.AndroidImportance;
  switch (importance) {
    case 'max':
      return A.MAX;
    case 'high':
      return A.HIGH;
    case 'low':
      return A.LOW;
    default:
      return A.DEFAULT;
  }
}

/**
 * Install the foreground handler and create the Android channels.
 *
 * Safe to call more than once: creating a channel that exists is a no-op on
 * Android, and setting the handler twice simply replaces it.
 */
export async function configureNotifications(): Promise<void> {
  const { Platform } = await import('react-native');
  if (Platform.OS === 'web') return;

  try {
    const Notifications = await import('expo-notifications');

    /*
     * Show notifications that arrive while the app is open.
     *
     * The default is to suppress them, which is wrong for this product: a customer
     * looking at the dashboard is exactly who needs to be told that money just left
     * their account. Banners only — no badge, since nothing in the app clears one
     * and a count that never goes down is worse than no count.
     */
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
    });

    if (Platform.OS === 'android') {
      for (const channel of ANDROID_CHANNELS) {
        await Notifications.setNotificationChannelAsync(channel.id, {
          name: channel.name,
          description: channel.description,
          importance: toExpoImportance(channel.importance, Notifications),
          vibrationPattern: channel.vibrate ? [0, 250, 250, 250] : undefined,
          lockscreenVisibility:
            Notifications.AndroidNotificationVisibility.PRIVATE,
        });
      }
    }
  } catch (err) {
    // Never let notification setup stop the app from starting. Money features do
    // not depend on it.
    console.warn('[notifications] configuration failed', err);
  }
}

async function readPermission(): Promise<{
  permission: PushPermission;
  canAskAgain: boolean;
}> {
  const Notifications = await import('expo-notifications');
  const result = await Notifications.getPermissionsAsync();
  const permission: PushPermission =
    result.status === 'granted'
      ? 'granted'
      : result.status === 'undetermined'
        ? 'undetermined'
        : 'denied';
  return { permission, canAskAgain: result.canAskAgain ?? false };
}

/**
 * The Expo push token for this device, or null.
 *
 * `projectId` is required by SDK 54 and is read from the resolved app config rather
 * than hardcoded, so it stays correct across the EAS project this app is linked to.
 */
async function readToken(): Promise<string | null> {
  try {
    const Notifications = await import('expo-notifications');
    const Constants = (await import('expo-constants')).default;
    const projectId =
      Constants.expoConfig?.extra?.eas?.projectId ??
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Constants as any)?.easConfig?.projectId;

    /*
     * Named rather than left to fail generically.
     *
     * SDK 54 requires a project id, and this app uses a dynamic config
     * (app.config.ts), which `eas build:configure` refuses to write to — so the id has
     * to be added to app.json by hand under extra.eas.projectId. Without it
     * getExpoPushTokenAsync throws a message about the project rather than about the
     * config, and the settings row would just say the device could not be registered.
     */
    if (!projectId) {
      console.warn(
        '[notifications] no EAS project id — push tokens cannot be issued. ' +
          'Run `eas init` and set expo.extra.eas.projectId in app.json.',
      );
      return null;
    }

    const token = await Notifications.getExpoPushTokenAsync({ projectId });
    return token.data ?? null;
  } catch (err) {
    // Thrown on a simulator, and when the project is not reachable.
    console.warn('[notifications] could not obtain a push token', err);
    return null;
  }
}

/** Current push state, without prompting. */
export async function getPushState(): Promise<PushState> {
  const platformSupported = await isSupportedPlatform();
  if (!platformSupported) {
    return derivePushState({
      platformSupported: false,
      permission: 'denied',
      canAskAgain: false,
      token: null,
    });
  }

  try {
    const { permission, canAskAgain } = await readPermission();
    const token = permission === 'granted' ? await readToken() : null;
    return derivePushState({
      platformSupported: true,
      permission,
      canAskAgain,
      token,
    });
  } catch {
    return derivePushState({
      platformSupported: true,
      permission: 'undetermined',
      canAskAgain: true,
      token: null,
    });
  }
}

/**
 * Ask for permission, then obtain and register a token.
 *
 * Returns the resulting state rather than a boolean so the caller can tell "the
 * customer said no" from "the customer said yes and we still cannot reach this
 * device", which need different things said about them.
 */
export async function enablePush(): Promise<PushState> {
  const platformSupported = await isSupportedPlatform();
  if (!platformSupported) {
    return derivePushState({
      platformSupported: false,
      permission: 'denied',
      canAskAgain: false,
      token: null,
    });
  }

  const Notifications = await import('expo-notifications');
  const existing = await readPermission();

  let permission = existing.permission;
  let canAskAgain = existing.canAskAgain;

  if (permission !== 'granted' && canAskAgain) {
    const asked = await Notifications.requestPermissionsAsync();
    permission =
      asked.status === 'granted'
        ? 'granted'
        : asked.status === 'undetermined'
          ? 'undetermined'
          : 'denied';
    canAskAgain = asked.canAskAgain ?? false;
  }

  const token = permission === 'granted' ? await readToken() : null;
  const state = derivePushState({
    platformSupported: true,
    permission,
    canAskAgain,
    token,
  });

  if (state.enabled) await registerPushToken(state.token);
  return state;
}

/**
 * Outcome of handing a token to the server.
 *
 * `unavailable` is distinct from `failed` so an older server — one deployed before
 * `/api/push/expo-token` existed — reads as "not yet", not as a fault. It must not be
 * reported as success either: until the server has the token it cannot reach the
 * device, and the settings row would otherwise claim push was on.
 */
export type TokenRegistration = 'stored' | 'unavailable' | 'failed';

/**
 * Send the token to the server.
 *
 * The server stores it in `push_devices` keyed uniquely on the token, so registering a
 * token that another account previously used reassigns it to this user rather than
 * leaving both rows live.
 */
export async function registerPushToken(
  token: string,
): Promise<TokenRegistration> {
  try {
    const { getOrCreateDeviceId } = await import('@/lib/api');
    const { Platform } = await import('react-native');
    await api.post('/api/push/expo-token', {
      token,
      platform: Platform.OS,
      deviceId: await getOrCreateDeviceId(),
    });
    return 'stored';
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 501)) {
      return 'unavailable';
    }
    console.warn('[notifications] token registration failed', err);
    return 'failed';
  }
}


/**
 * Subscribe to notification taps, and report the tap that launched the app.
 *
 * `onTap` receives the raw `data` payload; deciding where it leads is
 * `resolveNotificationRoute`'s job, and acting on it is the caller's.
 *
 * Returns an unsubscribe function. `getLastNotificationResponseAsync` is consulted
 * once because a tap that cold-starts the process happens before any listener can
 * exist, so it is the only way to see it.
 */
export async function subscribeToNotificationTaps(
  onTap: (data: unknown) => void,
): Promise<() => void> {
  const { Platform } = await import('react-native');
  if (Platform.OS === 'web') return () => {};

  try {
    const Notifications = await import('expo-notifications');

    const launchedBy = await Notifications.getLastNotificationResponseAsync();
    if (launchedBy) {
      onTap(launchedBy.notification.request.content.data);
    }

    const subscription = Notifications.addNotificationResponseReceivedListener(
      (response) => onTap(response.notification.request.content.data),
    );
    return () => subscription.remove();
  } catch (err) {
    console.warn('[notifications] could not subscribe to taps', err);
    return () => {};
  }
}


/**
 * The push token for this device, or null, without prompting for anything.
 *
 * Used on sign-out to tell the server which device to unregister. Returns null rather
 * than throwing on every failure path — a revoked permission, a simulator, an
 * unlinked EAS project — because none of those should be able to block signing out.
 */
export async function getCachedPushToken(): Promise<string | null> {
  const { Platform } = await import('react-native');
  if (Platform.OS === 'web') return null;
  try {
    const { permission } = await readPermission();
    if (permission !== 'granted') return null;
    return await readToken();
  } catch {
    return null;
  }
}
