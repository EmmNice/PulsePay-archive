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

describe('the hook downloads, announces, and does not restart by itself', () => {
  const HOOK = codeOnly(read('hooks/useOtaUpdates.ts'));

  it('announces a newly fetched bundle', () => {
    expect(HOOK).toMatch(/fetchUpdateAsync\(\)/);
    expect(HOOK, 'a fetched bundle must be announced').toMatch(/notifyUpdateReady\(\)/);
  });

  it('announces only when the fetch actually produced something new', () => {
    expect(HOOK).toMatch(/fetched\.isNew/);
  });

  it('never reloads on launch or on foreground', () => {
    const runStart = HOOK.indexOf('const run = async ()');
    const runEnd = HOOK.indexOf('void run();');
    expect(runStart).toBeGreaterThan(-1);
    expect(runEnd).toBeGreaterThan(runStart);
    expect(
      HOOK.slice(runStart, runEnd),
      'the launch/foreground path restarts the app — this is the "it logged me out" regression',
    ).not.toMatch(/reloadAsync/);

    const occurrences = (HOOK.match(/reloadAsync/g) ?? []).length;
    expect(occurrences, 'reloadAsync should exist in exactly one place').toBe(1);
    expect(HOOK).toMatch(/export async function applyPendingUpdate/);
  });
});

describe('the prompt', () => {
  const NOTICE = read('components/UpdateReadyNotice.tsx');
  const CODE = codeOnly(NOTICE);
  const HOME = codeOnly(read('app/(tabs)/index.tsx'));

  it('is mounted on the Home tab', () => {
    expect(HOME).toMatch(/<UpdateReadyNotice \/>/);
  });

  it('is NOT mounted in the root layout, where it could cover a PIN keypad', () => {
    expect(codeOnly(read('app/_layout.tsx'))).not.toMatch(/UpdateReadyNotice/);
  });

  it('seeds from the current state, not just from future events', () => {
    expect(CODE).toMatch(/useState\(isUpdateReady\)/);
    expect(CODE).toMatch(/onUpdateReady\(/);
  });

  it('restarts only from an explicit tap, and latches so a double tap cannot double-reload', () => {
    expect(CODE).toMatch(/applyPendingUpdate\(\)/);
    expect(CODE).toMatch(/setRestarting\(true\)/);
    expect(CODE, 'the restart control must disable itself once tapped').toMatch(/disabled=\{restarting\}/);
  });

  it('can be dismissed, because nothing is actually wrong', () => {
    expect(CODE).toMatch(/setDismissed\(true\)/);
    expect(CODE).toMatch(/if \(!ready \|\| dismissed\) return null;/);
  });

  it('says that the app will restart, so the consequences are not a surprise', () => {
    expect(NOTICE).toMatch(/Restart PulsePay to get the latest version/);
    expect(NOTICE).toMatch(/Update ready/);
  });
});

describe('a downloaded update is applied when the lock is already due', () => {
  const HOOK = codeOnly(read('hooks/useOtaUpdates.ts'));

  it('reuses AppLockGate\u2019s own predicate rather than inventing a threshold', () => {
    expect(HOOK).toMatch(/shouldLockAfterBackground\(\{/);
    expect(HOOK).toMatch(/from '@\/lib\/lockPolicy'/);
    expect(HOOK).toMatch(/readLockMode\(\)/);
  });

  it('only applies when a bundle is actually downloaded', () => {
    expect(HOOK).toMatch(/if \(!isUpdateReady\(\)\) return;/);
  });

  it('can never fire on the launch path', () => {
    expect(HOOK).toMatch(/if \(away === null\) return;/);
    expect(HOOK, 'the absence must be recorded when the app LEAVES, not read at launch').toMatch(
      /leftAt\.current = Date\.now\(\)/,
    );
  });

  it('keeps its own record of the absence instead of racing AppLockGate', () => {
    expect(HOOK).not.toMatch(/readBackgroundedAt/);
    expect(HOOK).toMatch(/const leftAt = useRef<number \| null>\(null\)/);
  });

  it('still applies for a customer who has turned the lock off', () => {
    expect(HOOK).toMatch(/LONG_ABSENCE_MS/);
    expect(HOOK).toMatch(/Date\.now\(\) - away >= LONG_ABSENCE_MS/);
  });

  it('scopes that fallback to the lock-off mode, so it cannot undercut a longer lock', () => {
    expect(HOOK).toMatch(/const lockIsOff = mode === 'never'/);
    expect(HOOK).toMatch(/!\(lockIsOff && Date\.now\(\) - away >= LONG_ABSENCE_MS\)/);
  });

  it('goes through applyPendingUpdate, so there is still exactly one reloadAsync', () => {
    expect(HOOK).toMatch(/await applyPendingUpdate\(\)/);
    expect((HOOK.match(/reloadAsync/g) ?? []).length).toBe(1);
  });

  it('checks for a new bundle on every foreground regardless', () => {
    const fn = HOOK.slice(HOOK.indexOf('const onForeground'));
    const guarded = fn.slice(0, fn.indexOf('if (away === null) return;'));
    expect(guarded, 'the update check must not be behind the lock condition').toMatch(/void run\(\)/);
  });
});

describe('the lock-is-due condition behaves correctly per lock mode', () => {
  const decide = (mode: LockMode, awayMs: number) => {
    const now = 1_000_000_000;
    const away = now - awayMs;
    const lockIsDue = shouldLockAfterBackground({ mode, backgroundedAt: away, now });
    const lockIsOff = mode === 'never';
    return lockIsDue || (lockIsOff && awayMs >= 15 * 60_000);
  };

  it('applies immediately-mode locks after a real absence', () => {
    expect(decide('immediately', 30_000)).toBe(true);
  });

  it('does NOT apply for a screenshot-length blink', () => {
    expect(decide('immediately', 500)).toBe(false);
  });

  it('waits for the customer\u2019s chosen delay on a timed lock', () => {
    expect(decide('5min', 60_000)).toBe(false);
    expect(decide('5min', 6 * 60_000)).toBe(true);
  });

  it('never undercuts a lock delay LONGER than the fallback', () => {
    expect(decide('30min', 20 * 60_000), '20 minutes into a 30-minute lock must not reload').toBe(
      false,
    );
    expect(decide('30min', 31 * 60_000)).toBe(true);
    expect(decide('15min', 16 * 60_000)).toBe(true);
  });

  it('falls back to a long absence only when the lock is off', () => {
    expect(decide('never', 60_000)).toBe(false);
    expect(decide('never', 20 * 60_000)).toBe(true);
  });
});
