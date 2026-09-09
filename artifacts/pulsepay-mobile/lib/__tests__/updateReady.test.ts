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
