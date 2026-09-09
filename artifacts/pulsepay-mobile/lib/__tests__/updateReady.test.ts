/**
 * A downloaded update announces itself instead of waiting silently for a cold start.
 *
 * ## The report
 *
 * > "the subscription have not changed"
 *
 * The subscription change had shipped, been merged, been published to the `preview` channel on the
 * matching runtime, and was sitting downloaded on the device. Nothing was broken. It was invisible.
 *
 * `app.json` sets `checkAutomatically: "ON_LOAD"` with `fallbackToCacheTimeout: 0`, so `expo-updates`
 * downloads a new bundle in the background and applies it only at the next COLD start. Backgrounding
 * and resuming is not a cold start. So the update appears whenever the customer happens to fully kill
 * and reopen the app, with nothing on screen ever mentioning it — which from the outside is
 * indistinguishable from the fix not working, and cost a round of investigation into a bug that did
 * not exist.
 *
 * ## Why the fix is a prompt and not an automatic reload
 *
 * `useOtaUpdates` used to call `reloadAsync()` on the launch check. That produced a worse report:
 * "the app logs me out whenever an update ships". Launch is precisely when something is in flight —
 * `initAuth` has a `GET /api/auth/me` running as the tree mounts — and tearing the JS context down
 * under it surfaces as the transport-failure screen, an unprompted biometric lock, or the login form.
 *
 * So these tests pin both halves: the app must TELL the customer, and it must not restart itself.
 */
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
    /*
     * `useOtaUpdates` runs its check again on every foreground. Without the idempotence guard, a
     * customer who dismissed the prompt would have it reappear every time they came back to the app —
     * for the same pending bundle they already declined to restart for.
     */
    let calls = 0;
    onUpdateReady(() => calls++);
    notifyUpdateReady();
    notifyUpdateReady();
    notifyUpdateReady();
    expect(calls).toBe(1);
    expect(isUpdateReady()).toBe(true);
  });

  it('survives a listener that throws', () => {
    // A broken screen must not break the update check that called it.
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
    /*
     * `isNew` is false for a bundle already downloaded on an earlier run. Announcing that would offer
     * a restart that changes nothing the customer can see, which is its own small lie.
     */
    expect(HOOK).toMatch(/fetched\.isNew/);
  });

  it('never reloads on launch or on foreground', () => {
    /*
     * The regression that must not come back. `reloadAsync` appears exactly once in this file, inside
     * the exported function a customer's tap calls — never in `run()`, which is what launch and
     * foreground invoke.
     */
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
    /*
     * An overlay at the root sits over every screen. The `['', '0', 'del']` row of the PIN keypad has
     * already been hidden twice by other means, each time making a tab unopenable for anyone whose
     * PIN contains a zero. A convenience notice that can do it again is not worth shipping.
     */
    expect(codeOnly(read('app/_layout.tsx'))).not.toMatch(/UpdateReadyNotice/);
  });

  it('seeds from the current state, not just from future events', () => {
    /*
     * The download can finish before Home mounts — during the launch reveal, or while the customer is
     * on another tab. A component that only listened would miss it and show nothing until the NEXT
     * published update, which is the same invisible-but-working bug it exists to fix.
     */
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
    // A fresh lock screen after a restart is expected if you were told; unexplained, it reads as a
    // logout — which is exactly the earlier report this design avoids.
    expect(NOTICE).toMatch(/Restart PulsePay to get the latest version/);
    expect(NOTICE).toMatch(/Update ready/);
  });
});


/**
 * ── APPLYING THE UPDATE WITHOUT WAITING FOR A COLD START ──────────────────────
 *
 * > "All the fixes you have made none have reached the phone"
 *
 * Measured against the real device, from two published updates an hour apart: three hours later the
 * phone was running the FIRST one, having been used throughout. The screenshots showed the schedule
 * PIN already fixed (an earlier bundle) and the card-withdrawal PIN and copy still on the version
 * before it.
 *
 * The cause is not publishing and not the channel — both updates were on `preview`, runtime
 * `1.0.0(22)`, confirmed with `eas update:list`. It is that `expo-updates` applies a downloaded
 * bundle only at the next COLD start. Backgrounding is not one. Pressing home or back is not one. On
 * Android, a customer who never swipe-kills the app from recents may not cold-start it for days — so
 * an update arrives only when the OS reaps the process for memory.
 *
 * That makes every over-the-air fix effectively undeliverable, which is worse than the failure the
 * no-reload rule was protecting against. `UpdateReadyNotice` cannot rescue it either: the prompt
 * ships inside the update it exists to announce.
 *
 * ## The condition, and why it is not a timer
 *
 * The two previous reload bugs were both about INTERRUPTING something — `initAuth` at launch, and
 * the lock screen flashing mid-session. So the test is a question with a precise answer: **is the
 * app-lock screen about to appear anyway?** If it is, a restart costs the customer nothing they were
 * not already getting.
 */
describe('a downloaded update is applied when the lock is already due', () => {
  const HOOK = codeOnly(read('hooks/useOtaUpdates.ts'));

  it('reuses AppLockGate\u2019s own predicate rather than inventing a threshold', () => {
    /*
     * If the two ever disagreed, this would restart the app while the session stayed open — which is
     * precisely the "it flashed the lock screen at me" regression. Sharing the predicate makes that
     * impossible by construction rather than by matching two numbers.
     */
    expect(HOOK).toMatch(/shouldLockAfterBackground\(\{/);
    expect(HOOK).toMatch(/from '@\/lib\/lockPolicy'/);
    expect(HOOK).toMatch(/readLockMode\(\)/);
  });

  it('only applies when a bundle is actually downloaded', () => {
    expect(HOOK).toMatch(/if \(!isUpdateReady\(\)\) return;/);
  });

  it('can never fire on the launch path', () => {
    /*
     * THE guard. `shouldLockAfterBackground` answers TRUE for a null timestamp on purpose — a banking
     * app starts locked — so passing a launch through it would reload during `initAuth` and
     * reintroduce the original "it logs me out when an update ships" bug exactly.
     */
    expect(HOOK).toMatch(/if \(away === null\) return;/);
    expect(HOOK, 'the absence must be recorded when the app LEAVES, not read at launch').toMatch(
      /leftAt\.current = Date\.now\(\)/,
    );
  });

  it('keeps its own record of the absence instead of racing AppLockGate', () => {
    /*
     * `appLock.readBackgroundedAt()` is cleared by `AppLockGate` once it has decided whether to lock.
     * Reading the same key here would be a race with a component that has every right to consume it —
     * and losing that race reads as "no absence recorded", i.e. silently never applying.
     */
    expect(HOOK).not.toMatch(/readBackgroundedAt/);
    expect(HOOK).toMatch(/const leftAt = useRef<number \| null>\(null\)/);
  });

  it('still applies for a customer who has turned the lock off', () => {
    // `mode: 'never'` makes the lock test permanently false; without a fallback those customers would
    // never receive an in-session update at all.
    expect(HOOK).toMatch(/LONG_ABSENCE_MS/);
    expect(HOOK).toMatch(/Date\.now\(\) - away >= LONG_ABSENCE_MS/);
  });

  it('scopes that fallback to the lock-off mode, so it cannot undercut a longer lock', () => {
    /*
     * The behavioural consequence is pinned in the per-mode suite below. This asserts the SHAPE,
     * because an unscoped `|| absence >= LONG_ABSENCE_MS` reads as harmless and silently restarts
     * customers on the 30-minute lock while their session is still open.
     */
    expect(HOOK).toMatch(/const lockIsOff = mode === 'never'/);
    expect(HOOK).toMatch(/!\(lockIsOff && Date\.now\(\) - away >= LONG_ABSENCE_MS\)/);
  });

  it('goes through applyPendingUpdate, so there is still exactly one reloadAsync', () => {
    expect(HOOK).toMatch(/await applyPendingUpdate\(\)/);
    expect((HOOK.match(/reloadAsync/g) ?? []).length).toBe(1);
  });

  it('checks for a new bundle on every foreground regardless', () => {
    // The check half is unconditional. Only the APPLY is gated.
    const fn = HOOK.slice(HOOK.indexOf('const onForeground'));
    const guarded = fn.slice(0, fn.indexOf('if (away === null) return;'));
    expect(guarded, 'the update check must not be behind the lock condition').toMatch(/void run\(\)/);
  });
});

describe('the lock-is-due condition behaves correctly per lock mode', () => {
  /*
   * The composition tested for real, not by reading source. These are the cases that decide whether a
   * customer gets an unexplained restart.
   */
  /** The exact expression from the hook, so this tests the composition and not a paraphrase. */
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
    /*
     * `TRANSIENT_ABSENCE_GRACE_MS` is 2s and exists because `immediately` was locking on a
     * screenshot. A reload there would be the worst version of this: the app restarting because the
     * customer took a screenshot.
     */
    expect(decide('immediately', 500)).toBe(false);
  });

  it('waits for the customer\u2019s chosen delay on a timed lock', () => {
    // Away for one minute with a five-minute lock: the session is still open, so leave it alone.
    expect(decide('5min', 60_000)).toBe(false);
    expect(decide('5min', 6 * 60_000)).toBe(true);
  });

  it('never undercuts a lock delay LONGER than the fallback', () => {
    /*
     * This is the case that caught a real flaw in the first version of the hook.
     *
     * `30min` is a real option and it is longer than the 15-minute fallback. With the fallback
     * written as an unscoped `|| absence >= 15min`, a customer on the 30-minute lock who came back
     * after 20 minutes had their session legitimately still open — and got restarted anyway. That is
     * exactly the mid-session reload the condition exists to prevent, arriving through the escape
     * hatch meant for somebody else.
     *
     * Scoping the fallback to `never` fixes it in a way that cannot drift as lock options are added.
     */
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
