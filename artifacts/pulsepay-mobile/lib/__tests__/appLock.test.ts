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
  isLockMode,
  lockDelayFor,
  shouldLockAfterBackground,
} from "../lockPolicy";

describe("lock timing", () => {
  const NOW = 1_700_000_000_000;

  it("locks immediately by default", () => {
    // A banking app returning from the background is exactly when a shoulder-surfer
    // or whoever picked up the handset gets a free look.
    expect(DEFAULT_LOCK_MODE).toBe("immediately");
    expect(lockDelayFor("immediately")).toBe(0);
  });

  it("locks as soon as the app has been backgrounded at all in immediate mode", () => {
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: NOW - 1, now: NOW }),
    ).toBe(true);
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
