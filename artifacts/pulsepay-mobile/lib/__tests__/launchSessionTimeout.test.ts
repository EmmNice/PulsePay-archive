import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  BILL_REQUEST_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  LAUNCH_SESSION_CHECK_TIMEOUT_MS,
} from '../apiTimeouts';
import { LAUNCH_AUTH_WAIT_CEILING_MS, launchDurationMs } from '../launchSequence';
import { retryButtonLabel } from '../retryBackoff';

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('(a) the cold-start session check is bounded', () => {
  it('is far below the ordinary request budget', () => {
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
  });

  it('is still generous for a slow connection', () => {
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
  });

  it('sits ABOVE the reveal ceiling, so the reveal still owns the brand moment', () => {
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeGreaterThan(LAUNCH_AUTH_WAIT_CEILING_MS);
  });

  it('pins the whole ordering in one place', () => {
    const chain = [
      launchDurationMs('full'),
      LAUNCH_AUTH_WAIT_CEILING_MS,
      LAUNCH_SESSION_CHECK_TIMEOUT_MS,
      DEFAULT_REQUEST_TIMEOUT_MS,
      BILL_REQUEST_TIMEOUT_MS,
    ];
    expect([...chain].sort((a, b) => a - b)).toEqual(chain);
  });

  it('bounds the worst-case blank-then-silent window to a few seconds', () => {
    const disclose = Number(
      /LAUNCH_WAIT_DISCLOSE_MS = (\d+)/.exec(read('app/index.tsx'))?.[1] ?? NaN,
    );
    expect(Number.isFinite(disclose)).toBe(true);
    expect(disclose).toBeLessThanOrEqual(2_500);
  });

  it('initAuth actually uses it on /api/auth/me', () => {
    const authContext = codeOnly(read('context/AuthContext.tsx'));
    const initAuth = authContext.slice(
      authContext.indexOf('const initAuth ='),
      authContext.indexOf('const retrySessionCheck'),
    );
    expect(initAuth).not.toBe('');
    expect(initAuth).toContain('/api/auth/me');
    expect(initAuth).toContain('LAUNCH_SESSION_CHECK_TIMEOUT_MS');
  });

  it('leaves every other read on the default budget', () => {
    const authContext = codeOnly(read('context/AuthContext.tsx'));
    const uses = authContext.match(/LAUNCH_SESSION_CHECK_TIMEOUT_MS/g) ?? [];
    expect(uses.length).toBe(2);
  });
});

describe('(b) the waiting canvas discloses itself instead of staying blank', () => {
  const index = codeOnly(read('app/index.tsx'));

  it('still has no spinner of any kind', () => {
    expect(index).not.toContain('ActivityIndicator');
    expect(index).not.toContain('ProgressBar');
  });

  it('keeps the flat launch-coloured canvas as the fast path', () => {
    expect(index).toContain('backgroundColor: colors.background');
  });

  it('gates the disclosure behind a timer, so a normal launch shows only the canvas', () => {
    expect(index).toContain('LAUNCH_WAIT_DISCLOSE_MS');
    expect(index).toContain('setTimeout');
    expect(index).toContain('clearTimeout');
  });

  it('says something once the grace period is up', () => {
    expect(index).toMatch(/Still connecting/);
  });

  it('does not claim to know whose fault it is yet', () => {
    expect(index.slice(index.indexOf('function LaunchWait'), index.indexOf('function ConnectionRetry')))
      .not.toMatch(/check your (internet|connection)/i);
  });
});

describe('(c) the retry no longer re-enters the blank branch', () => {
  const authContext = codeOnly(read('context/AuthContext.tsx'));
  const retry = authContext.slice(
    authContext.indexOf('const retrySessionCheck'),
    authContext.indexOf('const refreshUser'),
  );

  it('found the function', () => {
    expect(retry).not.toBe('');
    expect(retry).toContain('initAuth()');
  });

  it('does NOT flip isLoading back to true', () => {
    expect(retry).not.toContain('setIsLoading(true)');
  });

  it('does NOT clear sessionCheckFailed before the outcome is known', () => {
    expect(retry).not.toContain('setSessionCheckFailed(false)');
    expect(retry).not.toContain('setSessionCheckFailed(true)');
  });

  it('relies on initAuth, which sets both flags on every outcome', () => {
    const initAuth = authContext.slice(
      authContext.indexOf('const initAuth ='),
      authContext.indexOf('const retrySessionCheck'),
    );
    expect(initAuth).toContain('setSessionCheckFailed(false)');
    expect(initAuth).toContain('setSessionCheckFailed(true)');
    expect(initAuth).toContain('setIsLoading(false)');
  });

  it('ConnectionRetry still owns its own retrying state and label', () => {
    const index = codeOnly(read('app/index.tsx'));
    const component = index.slice(index.indexOf('function ConnectionRetry'));
    expect(component).toContain('setRetrying(true)');
    expect(component).toContain('retryButtonLabel({ retrying, waitSeconds })');
    expect(retryButtonLabel({ retrying: true, waitSeconds: 0 })).toBe('Trying…');
  });
});
