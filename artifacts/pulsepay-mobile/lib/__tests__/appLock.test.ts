/**
 * The app lock must fail CLOSED.
 *
 * ## The defect these tests exist for
 *
 * `AuthContext.biometricUnlock()` returned `true` — meaning unlocked — in three
 * situations that are not a successful authentication:
 *
 *     if (Platform.OS === 'web') return true;          // running on web
 *     if (!hasHardware || !isEnrolled) return true;    // no biometric hardware
 *     } catch { return true; }                          // ANY thrown error
 *
 * So the lock was bypassed by running on web, by a handset with nothing enrolled,
 * or by provoking any exception. The build directive is explicit that fake
 * biometric authentication must not be implemented, and the web app had already
 * deleted an equivalent piece of theatre.
 *
 * ## And the defect the FIX introduced, which these tests would have caught
 *
 * Changing the return type from `boolean` to an outcome object type-checked
 * cleanly while leaving the call site as `if (ok) { unlock() }` — and `if
 * (object)` is always true, so for a moment the lock opened unconditionally and a
 * wrong transaction PIN was accepted. TypeScript cannot see that; a test can.
 * Hence the call-site assertions at the bottom of this file.
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_LOCK_MODE,
  LOCK_MODES,
  TRANSIENT_ABSENCE_GRACE_MS,
  effectiveBackgroundDelayFor,
  isLockMode,
  lockDelayFor,
  shouldLockAfterBackground,
} from "../lockPolicy";

describe("lock timing", () => {
  const NOW = 1_700_000_000_000;

  it("defaults to five minutes, not to locking the moment the screen blanks", () => {
    /*
     * This was `immediately`, then `1min`, and both generated the same report: "the app
     * just sometimes logs you out or removes you from home and you need to put your
     * password to enter". A screen timeout, an incoming call, and glancing at the SMS
     * with the amount in it are all background transitions or foreground idle periods,
     * and one minute is shorter than most of them.
     *
     * Five minutes is not a weakening of the control that protects money. This gate
     * protects reading a balance; moving money is gated separately and independently by
     * `requireRecentActivity` server-side — which uses a five-minute window, so the two
     * now agree rather than the app lock firing five times before the server notices.
     *
     * Pinned to the literal on purpose, unlike most constants in these suites. A lock
     * default is a security decision: asserting only "it is one of the modes" would let
     * it become `never` without a single test failing.
     */
    expect(DEFAULT_LOCK_MODE).toBe("5min");
    // The aggressive options remain available for customers who want them.
    expect(LOCK_MODES).toContain("immediately");
    expect(LOCK_MODES).toContain("1min");
    // And the default must never be the opt-out.
    expect(DEFAULT_LOCK_MODE).not.toBe("never");
  });

  it("does not lock on an absence too short to be a departure", () => {
    /*
     * The Android hole. `TRANSIENT_INACTIVE_GRACE_MS` guards the `inactive` state,
     * but React Native documents `inactive` as iOS-only — Android goes straight
     * from `active` to `background`. So on Android every screenshot, notification
     * shade, permission dialog and screen blink was recorded as a departure and
     * locked the app on return, and Android is what we ship as the APK.
     *
     * The floor is applied on RETURN rather than by delaying the write, because the
     * write has to happen at once or a kill-and-relaunch could shed the lock.
     */
    expect(lockDelayFor("immediately")).toBe(0); // the raw setting is unchanged
    expect(effectiveBackgroundDelayFor("immediately")).toBe(TRANSIENT_ABSENCE_GRACE_MS);

    // A screenshot, or the screen blinking off and back on.
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: NOW - 1, now: NOW }),
    ).toBe(false);
    expect(
      shouldLockAfterBackground({
        mode: "immediately",
        backgroundedAt: NOW - (TRANSIENT_ABSENCE_GRACE_MS - 1),
        now: NOW,
      }),
    ).toBe(false);
  });

  it("still locks in immediate mode once the absence is real", () => {
    // The mode has to keep meaning something: past the grace, it locks at once.
    expect(
      shouldLockAfterBackground({
        mode: "immediately",
        backgroundedAt: NOW - TRANSIENT_ABSENCE_GRACE_MS,
        now: NOW,
      }),
    ).toBe(true);
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: NOW - 30_000, now: NOW }),
    ).toBe(true);
  });

  it("leaves every timed mode exactly as it was — the floor only touches `immediately`", () => {
    for (const mode of LOCK_MODES) {
      if (mode === "never" || mode === "immediately") continue;
      expect(effectiveBackgroundDelayFor(mode), mode).toBe(lockDelayFor(mode));
    }
  });

  it("keeps `never` meaning never, floor or no floor", () => {
    expect(effectiveBackgroundDelayFor("never")).toBeNull();
  });

  it("the grace is too short to read a balance in", () => {
    // The argument for forgiving an absence at all: the app has to be foregrounded,
    // interrupted and re-foregrounded inside the window, with the customer's own
    // session on screen throughout.
    expect(TRANSIENT_ABSENCE_GRACE_MS).toBeLessThanOrEqual(3_000);
    expect(TRANSIENT_ABSENCE_GRACE_MS).toBeGreaterThan(0);
  });

  it("waits for the configured delay in a timed mode", () => {
    const fiveMinutes = 5 * 60_000;
    expect(
      shouldLockAfterBackground({ mode: "5min", backgroundedAt: NOW - (fiveMinutes - 1_000), now: NOW }),
    ).toBe(false);
    expect(
      shouldLockAfterBackground({ mode: "5min", backgroundedAt: NOW - fiveMinutes, now: NOW }),
    ).toBe(true);
  });

  it("never locks on background when the customer chose never", () => {
    expect(lockDelayFor("never")).toBeNull();
    expect(
      shouldLockAfterBackground({ mode: "never", backgroundedAt: NOW - 10 * 60_000, now: NOW }),
    ).toBe(false);
  });

  it("LOCKS when there is no backgrounded timestamp at all", () => {
    /*
     * A missing record is a fresh launch, or a store that was cleared. Treating it
     * as "recently active" would hand over an unlocked session on every cold start,
     * which is the failure direction that matters.
     */
    for (const mode of LOCK_MODES) {
      if (mode === "never") continue;
      expect(
        shouldLockAfterBackground({ mode, backgroundedAt: null, now: NOW }),
        `${mode} must lock when no timestamp is recorded`,
      ).toBe(true);
    }
  });

  it("LOCKS when the timestamp is in the future", () => {
    /*
     * A future timestamp means the clock moved or the store was tampered with.
     * Either way it is not evidence of recent activity — and without this branch,
     * writing a far-future value would keep the app permanently unlocked.
     */
    expect(
      shouldLockAfterBackground({ mode: "30min", backgroundedAt: NOW + 60 * 60_000, now: NOW }),
    ).toBe(true);
  });

  it("measures elapsed time from wall clock, so killing the app cannot reset it", () => {
    // 31 minutes of real time have passed in a 30-minute mode. An in-memory timer
    // would have been destroyed with the process; a persisted timestamp survives.
    expect(
      shouldLockAfterBackground({ mode: "30min", backgroundedAt: NOW - 31 * 60_000, now: NOW }),
    ).toBe(true);
  });
});

describe("lock mode validation", () => {
  it("accepts every declared mode", () => {
    for (const mode of LOCK_MODES) expect(isLockMode(mode)).toBe(true);
  });

  it("rejects anything else, so a corrupted preference cannot widen the policy", () => {
    for (const bad of ["", "forever", "10min", null, undefined, 5, {}]) {
      expect(isLockMode(bad)).toBe(false);
    }
  });
});

describe("the unlock outcome contract", () => {
  /*
   * These read the source rather than executing it, because `attemptBiometricUnlock`
   * dynamically imports `expo-local-authentication`, which has no implementation
   * outside a native runtime. What matters is the shape of the decision, and that
   * is statically verifiable: there must be exactly one `unlocked: true` and it must
   * be guarded by the OS's own success flag.
   */
  /**
   * Comments are stripped before analysing.
   *
   * The module's own docblock QUOTES the three lines of the old fail-open
   * implementation, including `} catch { return true; }`. Without stripping, the
   * assertions below match the description of the bug rather than the code, and
   * report a defect that is only being explained. Analyse code; ignore prose.
   */
  const source = (() => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const raw = readFileSync(join(__dirname, "..", "appLock.ts"), "utf8");
    return raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  })();

  it("returns unlocked ONLY on the OS reporting success", () => {
    /*
     * Counts RETURNS, not occurrences — `{ unlocked: true }` also appears in the
     * BiometricUnlockOutcome union, which is a declaration rather than a way in.
     * Exactly one place may hand back an unlocked verdict.
     */
    const unlockingReturns = source.match(/return\s*\{\s*unlocked:\s*true/g) ?? [];
    expect(unlockingReturns).toHaveLength(1);
    // And that one is guarded by the OS's own success flag.
    expect(source).toMatch(/if \(result\.success\) return \{ unlocked: true \};/);
  });

  it("never unlocks from a catch block", () => {
    const catchBlocks = source.split(/catch\s*(?:\([^)]*\))?\s*\{/).slice(1);
    expect(catchBlocks.length).toBeGreaterThan(0);
    for (const block of catchBlocks) {
      const body = block.slice(0, block.indexOf("}"));
      expect(body, "a catch block must not report unlocked").not.toMatch(/unlocked:\s*true/);
      expect(body, "a catch block must not return a bare true").not.toMatch(/return\s+true/);
    }
  });

  it("never unlocks because biometrics are unavailable", () => {
    const guard = source.slice(
      source.indexOf("if (!availability.available)"),
      source.indexOf("if (!availability.available)") + 220,
    );
    expect(guard).toContain("unlocked: false");
    expect(guard).toContain("fallbackToPassword: true");
  });

  it("offers a password fallback on every failure path", () => {
    // Otherwise a customer whose sensor fails is locked out of their own money.
    const failures = source.match(/unlocked:\s*false/g) ?? [];
    const fallbacks = source.match(/fallbackToPassword:\s*true/g) ?? [];
    expect(fallbacks.length).toBe(failures.length);
  });

  it("does not accept the device passcode as a substitute for the account password", () => {
    /*
     * A device passcode proves possession of the handset, which the person holding a
     * stolen unlocked phone already has. The fallback has to be the PulsePay
     * password, which the server verifies.
     */
    expect(source).toContain("disableDeviceFallback: true");
  });
});

describe("call sites cannot truthy-test the outcome object", () => {
  const read = (relative: string) => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    return readFileSync(join(__dirname, "..", "..", relative), "utf8");
  };

  it("the unlock screen checks .unlocked, not the object", () => {
    /*
     * The regression this catches: `const ok = await biometricUnlock(); if (ok)`
     * type-checks and is always true. It briefly existed during this change.
     */
    const unlock = read("app/(auth)/unlock.tsx");
    expect(unlock).toContain("if (outcome.unlocked)");
    expect(unlock).not.toMatch(/const\s+ok\s*=\s*await\s+biometricUnlock\(\)/);
  });

  it("the unlock screen has a real server-verified password fallback", () => {
    const unlock = read("app/(auth)/unlock.tsx");
    expect(unlock).toContain("unlockWithPassword");
    // The old "Use password instead" just logged the customer out, which destroys
    // the session the lock exists to protect.
    expect(unlock).toContain("if (result.unlocked)");
  });

  it("every screen that verifies a PIN client-side checks .valid on the result", () => {
    /*
     * Same class of bug, worse consequence: `if (!valid)` on an object is always
     * false, so a WRONG PIN would have been accepted and the payment submitted.
     *
     * `card-detail.tsx` is deliberately NOT in this list any more — see the test
     * below. It no longer verifies a PIN on the client at all.
     */
    for (const screen of [
      "app/send-internal.tsx",
      "app/send-external.tsx",
      "app/vault-detail.tsx",
    ]) {
      const source = read(screen);
      expect(source, `${screen} must not truthy-test the PIN result object`).not.toMatch(
        /const\s+valid\s*=\s*await\s+verifyPin\(/,
      );
      expect(source, `${screen} must check .valid`).toContain("if (!pinCheck.valid)");
    }
  });

  it("card funding sends the PIN to the server instead of checking it locally", () => {
    /*
     * A stronger guarantee than checking `.valid`, and the fix for a real bug.
     *
     * Card funding used to call `verifyPin()` and then post the debit WITHOUT the
     * PIN. Two separate things happened: a client-side check that proved nothing to
     * the server, and `requirePinForDebit` on the route — which reads
     * `req.body.pin` — never being satisfied. Every funding attempt was refused
     * with PIN_REQUIRED even when the customer typed the correct PIN.
     *
     * Sending the PIN with the debit means the server verifies it exactly once, as
     * part of the operation it authorises, so one attempt is spent per real
     * attempt rather than two round trips disagreeing about what happened.
     */
    const source = read("app/card-detail.tsx");
    /*
     * Comments stripped before the absence checks. The fix is documented in place
     * and that documentation necessarily names the endpoint it stopped calling, so
     * a bare `not.toContain` would match the explanation rather than any code — a
     * test that fails precisely because the change was explained.
     */
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

    // No client-side verification of the transaction PIN remains.
    expect(code).not.toMatch(/await\s+verifyPin\(/);
    expect(code).not.toContain("/api/pin/verify");

    /*
     * The fund request carries the PIN — or, since biometric approval of the
     * transaction PIN shipped, a biometric grant nonce as an alternative. Both are
     * spread in conditionally rather than always present, because the server's
     * `checkPinForDebit` accepts either and a request should not send an empty
     * `pin: undefined` when it has a grant instead.
     */
    const fundCall = code.slice(code.indexOf("/api/cards/${cardId}/fund"));
    expect(fundCall.slice(0, 300)).toMatch(/pin\s*\}\s*:\s*\{\}/);
    expect(fundCall.slice(0, 300)).toContain("biometricAuthorization");

    // So does reveal, which is now PIN-gated server-side because a full PAN and
    // CVV are spendable anywhere online — and it too accepts the biometric
    // alternative.
    const revealCall = code.slice(code.indexOf("/api/cards/${cardId}/reveal"));
    expect(revealCall.slice(0, 200)).toMatch(/pin\s*\}\s*:\s*\{\}/);
    expect(revealCall.slice(0, 200)).toContain("biometricAuthorization");
  });

  it("card funding validates the amount BEFORE it asks for a PIN", () => {
    /*
     * The reported bug: the amount field and the PIN pad were on screen together
     * and the handler verified the PIN first, so a missing amount surfaced as
     * "Enter a valid amount" printed under the PIN dots — reading as "your PIN is
     * wrong" — after already spending an attempt against the counter that pauses
     * money-out for 24 hours. An amount typo could cost a day of transfers.
     *
     * The PIN step is now a separate mode reachable only once the amount and the FX
     * quote are valid.
     */
    const source = read("app/card-detail.tsx");

    // A distinct step, gated on a validity flag.
    expect(source).toContain("fundAmountValid");
    expect(source).toMatch(/disabled=\{!fundAmountValid\}/);
    expect(source).toContain("'fund-pin'");

    /*
     * And the PIN step states what it authorises, rather than a bare prompt.
     * Anchored on the RENDER site — `mode === 'fund-pin'` also appears in the FX
     * query's `enabled` condition, which is not what this is about.
     */
    expect(source).toContain("PinStepUp");
    const pinStep = source.slice(source.indexOf("{mode === 'fund-pin' && ("));
    // Widened from 700: the biometric props (`biometricScope`,
    // `onBiometricAuthorized`) added to this same element push `attemptsLeft`
    // further into the slice.
    expect(pinStep.slice(0, 1000)).toContain("summary=");
    expect(pinStep.slice(0, 1000)).toContain("attemptsLeft=");
  });

  it("money screens surface the backend's PIN message rather than a generic one", () => {
    // The backend sends the remaining attempts and, on the fourth failure, the
    // 24-hour restriction. Replacing that with "Incorrect PIN" throws it away.
    for (const screen of ["app/send-internal.tsx", "app/send-external.tsx"]) {
      expect(read(screen)).toContain("pinCheck.message");
    }
  });
});


/**
 * The auto-lock timeout, and why "1 minute" did nothing.
 *
 * Three separate faults made the chosen duration meaningless, and all three are
 * pinned here because none of them is visible in a typecheck:
 *
 *   1. `AppLockGate` read the mode once and the idle timer closed over that value,
 *      so a change in Settings took effect only after a relaunch — and the value it
 *      kept was usually `immediately`, which has no idle rule, so the timer bailed
 *      out on its first line.
 *   2. The tick was 15 seconds, so the shortest offered timeout could overrun by a
 *      quarter of its own length.
 *   3. The lock screen offered biometrics only when one preference flag was set,
 *      leaving a password-only screen on a handset whose fingerprint sensor worked
 *      everywhere else in the app.
 */
describe('the idle timeout is actually enforced', () => {
  it('checks often enough that a one-minute timeout means one minute', async () => {
    const { IDLE_CHECK_INTERVAL_MS, idleLockDelayFor } = await import('../lockPolicy');
    const shortest = idleLockDelayFor('1min')!;
    // Within 10% of the shortest offered timeout, so the setting is believable.
    expect(IDLE_CHECK_INTERVAL_MS).toBeLessThanOrEqual(shortest * 0.1);
    // ...but not so often that it is a busy loop.
    expect(IDLE_CHECK_INTERVAL_MS).toBeGreaterThanOrEqual(1_000);
  });

  it('bounds every mode by its delay plus one tick', async () => {
    const { IDLE_CHECK_INTERVAL_MS, idleLockDeadline, idleLockDelayFor } = await import('../lockPolicy');
    for (const mode of ['1min', '3min', '5min', '15min', '30min'] as const) {
      const delay = idleLockDelayFor(mode)!;
      expect(idleLockDeadline(mode)).toBe(delay + IDLE_CHECK_INTERVAL_MS);
    }
    // No deadline where there is no idle rule.
    expect(idleLockDeadline('never')).toBeNull();
    expect(idleLockDeadline('immediately')).toBeNull();
  });

  it('locks at each of the four durations the customer is offered', async () => {
    const { shouldLockAfterIdle } = await import('../lockPolicy');
    const now = 1_800_000_000_000;
    const cases: Array<[('1min' | '3min' | '5min' | '15min'), number]> = [
      ['1min', 60_000],
      ['3min', 180_000],
      ['5min', 300_000],
      ['15min', 900_000],
    ];
    for (const [mode, delay] of cases) {
      // One millisecond short: still unlocked.
      expect(
        shouldLockAfterIdle({ mode, lastActivityAt: now - delay + 1, now }),
        `${mode} must not lock early`,
      ).toBe(false);
      // Exactly the delay: locked. The boundary is inclusive.
      expect(shouldLockAfterIdle({ mode, lastActivityAt: now - delay, now }), `${mode} at the boundary`).toBe(true);
      // And well past it.
      expect(shouldLockAfterIdle({ mode, lastActivityAt: now - delay * 2, now }), `${mode} well past`).toBe(true);
    }
  });

  it('does not confuse the durations with each other', async () => {
    const { shouldLockAfterIdle } = await import('../lockPolicy');
    const now = 1_800_000_000_000;
    // Two minutes idle: locks on "1 minute", not on "3", "5" or "15".
    const twoMinutesAgo = now - 120_000;
    expect(shouldLockAfterIdle({ mode: '1min', lastActivityAt: twoMinutesAgo, now })).toBe(true);
    expect(shouldLockAfterIdle({ mode: '3min', lastActivityAt: twoMinutesAgo, now })).toBe(false);
    expect(shouldLockAfterIdle({ mode: '5min', lastActivityAt: twoMinutesAgo, now })).toBe(false);
    expect(shouldLockAfterIdle({ mode: '15min', lastActivityAt: twoMinutesAgo, now })).toBe(false);
  });
});

describe('the gate reacts to the setting, and offers biometrics', () => {
  const gate = () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    return fs.readFileSync(path.resolve(__dirname, '../../components/AppLockGate.tsx'), 'utf8');
  };

  it('subscribes to lock-mode changes instead of reading it once', () => {
    // Without the subscription, choosing "After 1 minute" in Settings does nothing
    // until the app is relaunched.
    const src = gate();
    expect(src).toContain('subscribeLockMode');
  });

  it('uses the shared tick constant rather than a hardcoded interval', () => {
    const src = gate();
    expect(src).toContain('IDLE_CHECK_INTERVAL_MS');
    expect(src).not.toContain('}, 15_000);');
  });

  it('offers biometric unlock only when the customer enabled it AND the device can', () => {
    /*
     * This assertion used to require `biometricAvailable || biometricEnabled`, and
     * that `||` was a bug the test was holding in place: it made the button appear,
     * and work, purely because the handset had a fingerprint enrolled — including
     * for a customer who had deliberately left biometric unlock switched off. On a
     * shared or family phone that is somebody else's finger opening an account whose
     * owner asked for password-only.
     *
     * Availability is still consulted, so we do not offer a button that cannot work
     * on hardware with nothing enrolled. Both conditions, not either.
     */
    const src = gate();
    expect(src).toContain('checkBiometricAvailability');
    expect(src).toContain('biometricEnabled && biometricAvailable');
    /*
     * Stripped of comments before the negative assertion, because the comment above
     * the JSX quotes the old condition in order to explain it — and an assertion
     * about what the code DOES must not be broken by what a comment SAYS.
     */
    const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(code).not.toContain('biometricAvailable || biometricEnabled');
  });

  it('drops the backgrounded record when it decides NOT to lock', () => {
    /*
     * Otherwise the gate fails OPEN on the next cold start: a timestamp left over
     * from a two-second glance is still inside a 5-minute delay an hour later, so an
     * app killed in the foreground and relaunched would read it as "recently active"
     * and skip the lock entirely.
     */
    const src = gate();
    const evaluate = src.slice(
      src.indexOf('const evaluateLock'),
      src.indexOf('* Evaluate once auth has resolved'),
    );
    expect(evaluate).toContain('clearBackgroundedAt');
    // And returning counts as activity, or the idle timer could fire on its next
    // tick using a timestamp from before the departure.
    expect(evaluate).toContain('lastActivity.current = Date.now()');
  });

  it('still offers the password, which is the only path on hardware without biometrics', () => {
    const src = gate();
    expect(src).toContain('submitPassword');
    expect(src).toContain('Use password instead');
  });
});

describe('writing the lock mode announces it', () => {
  it('notifies subscribers so a live screen can react', async () => {
    // Asserted on the source rather than by calling it: appLock.ts imports
    // react-native transitively (secureStorage), which a node test cannot parse.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(__dirname, '../appLock.ts'), 'utf8');
    const write = src.slice(src.indexOf('export async function writeLockMode'));
    const body = write.slice(0, write.indexOf('\n}'));
    expect(body).toContain('preferenceStore.set');
    expect(body).toContain('lockModeListeners');
    // The write must come first, so a listener that re-reads the store sees the value.
    expect(body.indexOf('preferenceStore.set')).toBeLessThan(body.indexOf('lockModeListeners.forEach'));
  });
});

describe('a credential is only discarded when the server refuses it', () => {
  const read = (rel: string) => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    return fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
  };

  it('cold start does not sign the customer out because the network failed', () => {
    // `initAuth` used to be `catch { await clearSession() }`, so opening the app
    // offline deleted a session that was still valid on the server.
    const src = read('../../context/AuthContext.tsx');
    const init = src.slice(src.indexOf('const initAuth = async'), src.indexOf('const refreshUser'));
    expect(init).toContain('shouldClearStoredSession(err)');
    expect(init).not.toMatch(/catch\s*\{\s*await clearSession\(\);?\s*\}/);
  });

  it('reads the biometric preference independently of the profile request', () => {
    // They were one Promise.all, so a failed /api/auth/me also lost the flag that
    // puts biometrics on the lock screen.
    const src = read('../../context/AuthContext.tsx');
    const init = src.slice(src.indexOf('const initAuth = async'), src.indexOf('const refreshUser'));
    expect(init).not.toContain('Promise.all');
    expect(init).toContain('PREFERENCE_KEYS.biometricPreferred');
  });

  it('keeps the biometric token through a rate limit or a server fault', () => {
    const src = read('../../context/AuthContext.tsx');
    const fn = src.slice(src.indexOf('const biometricLogin = useCallback'));
    const body = fn.slice(0, fn.indexOf('const enableBiometricLogin'));
    expect(body).toContain('shouldForgetBiometricCredentialForStatus(response.status)');
    // The unconditional delete is gone.
    expect(body).not.toMatch(/if \(!response\.ok\) \{\s*\/\*[\s\S]*?\*\/\s*await clearBiometricToken/);
  });
});
