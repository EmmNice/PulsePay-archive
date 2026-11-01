import { describe, expect, it, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { shouldLockAfterBackground, type LockMode } from '../lockPolicy';
import {
  isUpdateReady,
  notifyUpdateReady,
  onUpdateReady,
  __resetUpdateReadyForTests,
} from '../updateReady';

const ROOT = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const codeOnly = (t: string) =>
  t
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*\*.*$/gm, ' ');

beforeEach(() => __resetUpdateReadyForTests());

describe('the update-ready bus', () => {
  it('starts false and flips once told', () => {
    expect(isUpdateReady()).toBe(false);
    notifyUpdateReady();
    expect(isUpdateReady()).toBe(true);
  });

  it('tells every listener', () => {
    let a = 0;
    let b = 0;
    onUpdateReady(() => a++);
    onUpdateReady(() => b++);
    notifyUpdateReady();
    expect([a, b]).toEqual([1, 1]);
  });

  it('announces only once, so a foreground re-check cannot re-show a dismissed prompt', () => {
    let calls = 0;
    onUpdateReady(() => calls++);
    notifyUpdateReady();
    notifyUpdateReady();
    notifyUpdateReady();
    expect(calls).toBe(1);
    expect(isUpdateReady()).toBe(true);
  });

  it('survives a listener that throws', () => {
    let reached = false;
    onUpdateReady(() => {
      throw new Error('bad screen');
    });
    onUpdateReady(() => {
      reached = true;
    });
    expect(() => notifyUpdateReady()).not.toThrow();
    expect(reached).toBe(true);
  });

  it('unsubscribes', () => {
    let calls = 0;
    const off = onUpdateReady(() => calls++);
    off();
    notifyUpdateReady();
    expect(calls).toBe(0);
  });
});

describe('updates apply by themselves, with no restart prompt', () => {
  const HOOK = read('hooks/useOtaUpdates.ts');

  it('downloads a new bundle and applies it while the app is still opening', () => {
    expect(HOOK).toContain('Updates.fetchUpdateAsync()');
    expect(HOOK).toMatch(/if \(fetched\.isNew\) \{[\s\S]*?Date\.now\(\) - LAUNCHED_AT < APPLY_AT_LAUNCH_WINDOW_MS[\s\S]*?await applyPendingUpdate\(\)/);
  });

  it('otherwise applies it when the customer comes back after being away', () => {
    expect(HOOK).toContain('if (Date.now() - away < AWAY_BEFORE_APPLY_MS) return;');
  });

  it('has exactly one reload, and no Update ready card anywhere', () => {
    expect([...HOOK.matchAll(/reloadAsync\(/g)]).toHaveLength(1);
    expect(read('app/(tabs)/index.tsx')).not.toContain('UpdateReadyNotice');
  });
});
