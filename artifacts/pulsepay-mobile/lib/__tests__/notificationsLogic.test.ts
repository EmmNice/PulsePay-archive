import { describe, expect, it } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  ANDROID_CHANNELS,
  derivePushState,
  describePushState,
  NOTIFICATION_FALLBACK_ROUTE,
  NOTIFICATION_ROUTES,
  resolveNotificationRoute,
  TRANSACTION_CHANNEL_ID,
} from '../notificationsLogic';

describe('push state', () => {
  const base = {
    platformSupported: true,
    permission: 'granted' as const,
    canAskAgain: true,
    token: 'ExponentPushToken[abc123]',
  };

  it('is on only with permission AND a token', () => {
    expect(derivePushState(base)).toEqual({
      enabled: true,
      token: 'ExponentPushToken[abc123]',
    });
  });

  it('is not on when permission was granted but no token was issued', () => {
    const state = derivePushState({ ...base, token: null });
    expect(state.enabled).toBe(false);
    expect(state).toMatchObject({ reason: 'no_token' });
  });

  it('is not on when a token is cached but permission is gone', () => {
    const state = derivePushState({
      ...base,
      permission: 'denied',
      canAskAgain: false,
    });
    expect(state.enabled).toBe(false);
  });

  it('reports unsupported ahead of anything else', () => {
    const state = derivePushState({ ...base, platformSupported: false });
    expect(state).toEqual({
      enabled: false,
      reason: 'unsupported',
      canAskAgain: false,
    });
  });

  it('has never been asked', () => {
    expect(
      derivePushState({ ...base, permission: 'undetermined', token: null }),
    ).toMatchObject({ reason: 'undetermined', canAskAgain: true });
  });

  it('separates a refusal that can be retried from one that cannot', () => {
    expect(
      derivePushState({
        ...base,
        permission: 'denied',
        canAskAgain: true,
        token: null,
      }),
    ).toMatchObject({ reason: 'denied', canAskAgain: true });

    expect(
      derivePushState({
        ...base,
        permission: 'denied',
        canAskAgain: false,
        token: null,
      }),
    ).toMatchObject({ reason: 'blocked', canAskAgain: false });
  });

  it('describes every state without claiming more than is true', () => {
    const on = describePushState({ enabled: true, token: 't' });
    expect(on).toMatch(/on/i);

    for (const reason of [
      'unsupported',
      'undetermined',
      'blocked',
      'denied',
      'no_token',
    ] as const) {
      const text = describePushState({
        enabled: false,
        reason,
        canAskAgain: false,
      });
      expect(text.length, reason).toBeGreaterThan(0);
      expect(text, reason).not.toBe(on);
    }
  });
});

describe('notification tap target', () => {
  it('maps the paths the server already sends', () => {
    expect(resolveNotificationRoute({ url: '/cards' })).toBe('/(tabs)/cards');
    expect(resolveNotificationRoute({ url: '/settings' })).toBe('/settings');
  });

  it('ignores a query string and a trailing slash', () => {
    expect(resolveNotificationRoute({ url: '/cards?id=7' })).toBe('/(tabs)/cards');
    expect(resolveNotificationRoute({ url: '/cards/' })).toBe('/(tabs)/cards');
  });

  it('sends anything unrecognised to the fallback rather than following it', () => {
    for (const url of [
      '/admin',
      '/../admin',
      'https://evil.example/x',
      '/kyc/bvn',
      '',
      '/cards/../admin',
    ]) {
      expect(resolveNotificationRoute({ url }), url).toBe(
        NOTIFICATION_FALLBACK_ROUTE,
      );
    }
  });

  it('survives a payload that is missing, empty or the wrong type', () => {
    for (const data of [undefined, null, {}, 'string', 42, { url: 5 }, []]) {
      expect(resolveNotificationRoute(data)).toBe(NOTIFICATION_FALLBACK_ROUTE);
    }
  });

  it('every allowlisted destination is a real file route', () => {
    const APP_DIR = join(__dirname, '..', '..', 'app');

    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const full = join(dir, entry);
        return statSync(full).isDirectory() ? walk(full) : [full];
      });

    const routes = new Set<string>();
    for (const file of walk(APP_DIR).filter((f) => f.endsWith('.tsx'))) {
      const rel = relative(APP_DIR, file).replace(/\\/g, '/');
      if (rel.endsWith('_layout.tsx')) continue;
      const route = ('/' + rel.replace(/\.tsx$/, '')).replace(/\/index$/, '') || '/';
      routes.add(route);
      routes.add(route.replace(/\/\([^)]+\)/g, '') || '/');
    }

    const destinations = [
      ...new Set([...Object.values(NOTIFICATION_ROUTES), NOTIFICATION_FALLBACK_ROUTE]),
    ];
    expect(destinations.length).toBeGreaterThan(0);

    const missing = destinations.filter((r) => !routes.has(r));
    expect(
      missing,
      `Notification destinations with no matching file route:\n${missing
        .map((m) => `  ${m}`)
        .join('\n')}`,
    ).toEqual([]);
  });
});

describe('android channels', () => {
  it('gives money its own channel at the highest importance', () => {
    const transactions = ANDROID_CHANNELS.find(
      (c) => c.id === TRANSACTION_CHANNEL_ID,
    );
    expect(transactions).toBeDefined();
    expect(transactions?.importance).toBe('max');
  });

  it('keeps general separate from transactions so one can be silenced alone', () => {
    const ids = ANDROID_CHANNELS.map((c) => c.id);
    expect(ids).toContain(TRANSACTION_CHANNEL_ID);
    expect(ids).toContain('general');
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('names every channel, which Android shows to the customer', () => {
    for (const channel of ANDROID_CHANNELS) {
      expect(channel.name.length, channel.id).toBeGreaterThan(0);
      expect(channel.description.length, channel.id).toBeGreaterThan(0);
    }
  });
});
