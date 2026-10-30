import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { actionForNotification, resolveNotificationRoute, type InboxNotification } from '../notificationsLogic';

const base: InboxNotification = {
  id: 1,
  title: 'Your case has been resolved',
  body: 'Case PP-519207: the transfer reached the other bank this morning.',
  type: 'support',
  isRead: false,
  createdAt: '2026-10-30T10:00:00.000Z',
};

describe('tapping a notification', () => {
  const screen = fs.readFileSync(path.join(process.cwd(), 'app/notifications.tsx'), 'utf8');

  it('always opens the full message first', () => {
    const at = screen.indexOf('const openNotification');
    const fn = screen.slice(at, screen.indexOf('};', at));
    expect(fn).toContain('setDetail(n)');
    expect(fn).not.toContain('router.push');
    expect(screen).toContain('testID="notification-detail-body"');
  });
});

describe('the button under a notification', () => {
  it("uses the sender's own call to action first", () => {
    const a = actionForNotification({
      ...base,
      actionType: 'INTERNAL_ROUTE',
      actionTarget: '/support/PP-519207',
      actionLabel: 'View case',
    });
    expect(a).toEqual({ label: 'View case', kind: 'internal', route: '/support/PP-519207' });
  });

  it('opens the case for an older support notice with no action saved', () => {
    expect(actionForNotification(base)).toEqual({ label: 'View case', kind: 'internal', route: '/support/PP-519207' });
  });

  it('opens the cases list when a support notice names no case', () => {
    expect(actionForNotification({ ...base, body: 'We replied.' })).toMatchObject({ route: '/support/tickets' });
  });

  it('offers nothing for a plain announcement', () => {
    expect(actionForNotification({ ...base, type: 'info', body: 'New feature' })).toBeNull();
  });
});

describe('push taps reach a support case and nothing looser', () => {
  it('accepts a case path', () => {
    expect(resolveNotificationRoute({ url: '/support/PP-519207' })).toBe('/support/PP-519207');
  });
  it('rejects anything else under /support', () => {
    expect(resolveNotificationRoute({ url: '/support/../settings' })).toBe('/(tabs)');
    expect(resolveNotificationRoute({ url: '/support/PP-1' })).toBe('/(tabs)');
  });
});
