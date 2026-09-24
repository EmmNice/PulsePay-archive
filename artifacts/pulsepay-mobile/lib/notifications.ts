import { api, ApiError } from '@/lib/api';
import {
  ANDROID_CHANNELS,
  derivePushState,
  type ChannelImportance,
  type PushPermission,
  type PushState,
} from '@/lib/notificationsLogic';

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

export async function configureNotifications(): Promise<void> {
  const { Platform } = await import('react-native');
  if (Platform.OS === 'web') return;

  try {
    const Notifications = await import('expo-notifications');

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

async function readToken(): Promise<string | null> {
  try {
    const Notifications = await import('expo-notifications');
    const Constants = (await import('expo-constants')).default;
    const projectId =
      Constants.expoConfig?.extra?.eas?.projectId ??
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Constants as any)?.easConfig?.projectId;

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
    console.warn('[notifications] could not obtain a push token', err);
    return null;
  }
}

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

export type TokenRegistration = 'stored' | 'unavailable' | 'failed';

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
