import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  categorizeNotification,
  NOTIFICATION_CATEGORY_LABELS,
  NOTIFICATION_INBOX_FALLBACK_ROUTE,
  notificationRouteForType,
  unreadCount,
  type InboxNotification,
} from '../notificationsLogic';
import { formatRelativeTime } from '../time';

describe('notification categories', () => {
  it('groups money events under financial', () => {
    for (const type of [
      'credit', 'debit', 'transfer', 'card_spend', 'card_funding',
      'airtime', 'data', 'electricity', 'cable', 'wallet_funded', 'subscription',
    ]) {
      expect(categorizeNotification(type), type).toBe('financial');
    }
  });

  it('groups sign-ins and PIN/security events under security', () => {
    for (const type of ['security', 'pin', 'login', 'alert']) {
      expect(categorizeNotification(type), type).toBe('security');
    }
  });

  it('is case-insensitive', () => {
    expect(categorizeNotification('CARD_SPEND')).toBe('financial');
    expect(categorizeNotification('Security')).toBe('security');
  });

  it('falls back to account for unknown, null or empty types', () => {
    // The neutral bucket — an unknown type must still be shown, not dropped.
    expect(categorizeNotification('something_new')).toBe('account');
    expect(categorizeNotification(null)).toBe('account');
    expect(categorizeNotification(undefined)).toBe('account');
    expect(categorizeNotification('')).toBe('account');
  });

  it('has a label for every category it can produce', () => {
    for (const type of ['credit', 'security', 'kyc', 'product', 'unknown']) {
      const cat = categorizeNotification(type);
      expect(NOTIFICATION_CATEGORY_LABELS[cat]).toBeTruthy();
    }
  });
});

describe('unread count', () => {
  const n = (id: number, isRead: boolean): InboxNotification => ({
    id, isRead, title: 't', body: 'b', type: 'info', createdAt: new Date().toISOString(),
  });

  it('counts only unread rows', () => {
    expect(unreadCount([n(1, false), n(2, true), n(3, false)])).toBe(2);
  });

  it('is zero for an empty list or all-read', () => {
    expect(unreadCount([])).toBe(0);
    expect(unreadCount([n(1, true), n(2, true)])).toBe(0);
  });
});

describe('notification tap destinations resolve to real routes', () => {
  /*
   * Same guard routes.test.ts applies to router.push call sites: a destination that
   * is not a real file route is a runtime crash the moment a customer taps a
   * notification. This checks every route this module can emit against the app tree.
   */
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

  it('every mapped type resolves to a file route', () => {
    for (const type of [
      'card_spend', 'card_funding', 'airtime', 'data', 'electricity',
      'cable', 'bill', 'kyc', 'subscription',
    ]) {
      const dest = notificationRouteForType(type);
      expect(routes.has(dest), `${type} → ${dest}`).toBe(true);
    }
  });

  it('the fallback route exists', () => {
    expect(routes.has(NOTIFICATION_INBOX_FALLBACK_ROUTE)).toBe(true);
  });

  it('unknown and null types land on the fallback', () => {
    expect(notificationRouteForType('mystery')).toBe(NOTIFICATION_INBOX_FALLBACK_ROUTE);
    expect(notificationRouteForType(null)).toBe(NOTIFICATION_INBOX_FALLBACK_ROUTE);
  });
});

describe('relative time', () => {
  const now = new Date('2026-08-18T12:00:00Z').getTime();

  it('reads recent times as terse ages', () => {
    expect(formatRelativeTime('2026-08-18T11:59:30Z', now)).toBe('just now');
    expect(formatRelativeTime('2026-08-18T11:45:00Z', now)).toBe('15m');
    expect(formatRelativeTime('2026-08-18T09:00:00Z', now)).toBe('3h');
    expect(formatRelativeTime('2026-08-16T12:00:00Z', now)).toBe('2d');
  });

  it('shows an absolute date beyond a week', () => {
    // Older than 7 days → a day/month label rather than an ever-growing "Nd".
    const out = formatRelativeTime('2026-07-01T12:00:00Z', now);
    expect(out).not.toMatch(/^\d+[mhd]$/);
    expect(out.length).toBeGreaterThan(0);
  });

  it('treats a future timestamp as just now rather than negative', () => {
    // Device/server clock skew: a notification cannot arrive from the future.
    expect(formatRelativeTime('2026-08-18T12:05:00Z', now)).toBe('just now');
  });

  it('returns empty string for an unparseable date', () => {
    expect(formatRelativeTime('not-a-date', now)).toBe('');
  });
});
