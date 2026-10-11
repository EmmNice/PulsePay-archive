import { describe, expect, it } from 'vitest';

import { describeBundleAge } from '../diagnosticsLogic';

const NOW = Date.parse('2026-09-07T06:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('a build that can receive updates', () => {
  it('says so plainly when the bundle is fresh', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(10 * 60_000),
      now: NOW,
    });
    expect(r.tone).toBe('ok');
    expect(r.text).toMatch(/up to date/i);
  });

  it('warns once the bundle is hours old', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(9 * HOUR),
      now: NOW,
    });
    expect(r.tone).toBe('warn');
    expect(r.text).toContain('9 hours ago');
    expect(r.text).toMatch(/close and reopen/i);
  });

  it('is emphatic once it is a day behind', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(2 * DAY + 3 * HOUR),
      now: NOW,
    });
    expect(r.tone).toBe('bad');
    expect(r.text).toContain('2 days ago');
    expect(r.text).toMatch(/not in it/i);
  });

  it('names the channel, because that is half the diagnosis', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'production',
      bundleCreatedAt: ago(5 * HOUR),
      now: NOW,
    });
    expect(r.text).toContain('production');
  });

  it('pluralises one day correctly', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(DAY + HOUR),
      now: NOW,
    });
    expect(r.text).toContain('1 day ago');
    expect(r.text).not.toContain('1 days');
  });
});

describe('a build that has never been updated', () => {
  it('says the code is the one compiled in, and names the channel it is waiting on', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: true,
      updateChannel: 'production',
      bundleCreatedAt: null,
      now: NOW,
    });
    expect(r.tone).toBe('bad');
    expect(r.text).toMatch(/compiled into the app/i);
    expect(r.text).toContain('production');
    expect(r.text).toMatch(/new app is installed/i);
  });

  it('treats a missing publish date as embedded, not as fresh', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: null,
      now: NOW,
    });
    expect(r.tone).toBe('bad');
  });

  it('never reports "up to date" for an unparseable date', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: 'not-a-date',
      now: NOW,
    });
    expect(r.tone).not.toBe('ok');
  });
});

describe('a development build', () => {
  it('says updates are off rather than claiming freshness', () => {
    const r = describeBundleAge({
      updatesEnabled: false,
      runningEmbeddedBundle: true,
      updateChannel: '(none)',
      bundleCreatedAt: null,
      now: NOW,
    });
    expect(r.tone).toBe('warn');
    expect(r.text).toMatch(/development/i);
    expect(r.text).not.toMatch(/up to date/i);
  });
});

describe('the bill request budget', () => {
  it('leaves room above the server vend deadline', async () => {
    const { BILL_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS } = await import('../apiTimeouts');
    const SERVER_VEND_DEADLINE_MS = 60_000;
    expect(BILL_REQUEST_TIMEOUT_MS).toBeGreaterThan(SERVER_VEND_DEADLINE_MS);
    expect(BILL_REQUEST_TIMEOUT_MS).toBeGreaterThan(DEFAULT_REQUEST_TIMEOUT_MS);
  });

  it('does not raise the DEFAULT budget, which would slow every failed read', async () => {
    const { DEFAULT_REQUEST_TIMEOUT_MS } = await import('../apiTimeouts');
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(45_000);
  });
});

describe('the Fin request budget', () => {
  it('allows financial context plus complete primary and fallback attempts', async () => {
    const { DEFAULT_REQUEST_TIMEOUT_MS, FIN_REQUEST_TIMEOUT_MS } = await import('../apiTimeouts');
    expect(FIN_REQUEST_TIMEOUT_MS).toBe(120_000);
    expect(FIN_REQUEST_TIMEOUT_MS).toBeGreaterThan(DEFAULT_REQUEST_TIMEOUT_MS);
  });
});