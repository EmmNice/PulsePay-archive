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
    expect(DEFAULT_LOCK_MODE).toBe("5min");
    expect(LOCK_MODES).toContain("immediately");
    expect(LOCK_MODES).toContain("1min");
    expect(DEFAULT_LOCK_MODE).not.toBe("never");
  });

  it("does not lock on an absence too short to be a departure", () => {
    expect(lockDelayFor("immediately")).toBe(0);
    expect(effectiveBackgroundDelayFor("immediately")).toBe(TRANSIENT_ABSENCE_GRACE_MS);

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
    expect(TRANSIENT_ABSENCE_GRACE_MS).toBeLessThanOrEqual(10_000);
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
    for (const mode of LOCK_MODES) {
      if (mode === "never") continue;
      expect(
        shouldLockAfterBackground({ mode, backgroundedAt: null, now: NOW }),
        `${mode} must lock when no timestamp is recorded`,
      ).toBe(true);
    }
  });

  it("LOCKS when the timestamp is in the future", () => {
    expect(
      shouldLockAfterBackground({ mode: "30min", backgroundedAt: NOW + 60 * 60_000, now: NOW }),
    ).toBe(true);
  });

  it("measures elapsed time from wall clock, so killing the app cannot reset it", () => {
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
  const source = (() => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const raw = readFileSync(join(__dirname, "..", "appLock.ts"), "utf8");
    return raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  })();

  it("returns unlocked ONLY on the OS reporting success", () => {
    const unlockingReturns = source.match(/return\s*\{\s*unlocked:\s*true/g) ?? [];
    expect(unlockingReturns).toHaveLength(1);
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
    const failures = source.match(/unlocked:\s*false/g) ?? [];
    const fallbacks = source.match(/fallbackToPassword:\s*true/g) ?? [];
    expect(fallbacks.length).toBe(failures.length);
  });

  it("does not accept the device passcode as a substitute for the account password", () => {
    expect(source).toContain("disableDeviceFallback: true");
  });
});

describe("call sites cannot truthy-test the outcome object", () => {
  const read = (relative: string) => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    return readFileSync(join(__dirname, "..", "..", relative), "utf8");
  };

  it("the lock gate checks .unlocked, not the object", () => {
    const gate = read("components/AppLockGate.tsx");
    expect(gate).toContain("if (outcome.unlocked)");
    expect(gate).not.toMatch(/const\s+ok\s*=\s*await\s+biometricUnlock\(\)/);
  });

  it("the lock gate has a real server-verified password fallback", () => {
    const gate = read("components/AppLockGate.tsx");
    expect(gate).toContain("unlockWithPassword");
    expect(gate).toContain("if (result.unlocked)");
  });

  it("every screen that verifies a PIN client-side checks .valid on the result", () => {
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
    const source = read("app/card-detail.tsx");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

    expect(code).not.toMatch(/await\s+verifyPin\(/);
    expect(code).not.toContain("/api/pin/verify");

    const fundCall = code.slice(code.indexOf("/api/cards/${cardId}/fund"));
    expect(fundCall.slice(0, 300)).toMatch(/pin\s*\}\s*:\s*\{\}/);
    expect(fundCall.slice(0, 300)).toContain("biometricAuthorization");

    const revealCall = code.slice(code.indexOf("/api/cards/${cardId}/reveal"));
    expect(revealCall.slice(0, 200)).toMatch(/pin\s*\}\s*:\s*\{\}/);
    expect(revealCall.slice(0, 200)).toContain("biometricAuthorization");
  });

  it("card funding validates the amount BEFORE it asks for a PIN", () => {
    const source = read("app/card-detail.tsx");

    expect(source).toContain("fundAmountValid");
    expect(source).toMatch(/disabled=\{!fundAmountValid\}/);
    expect(source).toContain("'fund-pin'");

    expect(source).toContain("PinStepUp");
    const pinStep = source.slice(source.indexOf("{mode === 'fund-pin' && ("));
    expect(pinStep.slice(0, 1000)).toContain("summary=");
    expect(pinStep.slice(0, 1000)).toContain("attemptsLeft=");
  });

  it("money screens surface the backend's PIN message rather than a generic one", () => {
    for (const screen of ["app/send-internal.tsx", "app/send-external.tsx"]) {
      expect(read(screen)).toContain("pinCheck.message");
    }
  });
});

describe('the idle timeout is actually enforced', () => {
  it('checks often enough that a one-minute timeout means one minute', async () => {
    const { IDLE_CHECK_INTERVAL_MS, idleLockDelayFor } = await import('../lockPolicy');
    const shortest = idleLockDelayFor('1min')!;
    expect(IDLE_CHECK_INTERVAL_MS).toBeLessThanOrEqual(shortest * 0.1);
    expect(IDLE_CHECK_INTERVAL_MS).toBeGreaterThanOrEqual(1_000);
  });

  it('bounds every mode by its delay plus one tick', async () => {
    const { IDLE_CHECK_INTERVAL_MS, idleLockDeadline, idleLockDelayFor } = await import('../lockPolicy');
    for (const mode of ['1min', '3min', '5min', '15min', '30min'] as const) {
      const delay = idleLockDelayFor(mode)!;
      expect(idleLockDeadline(mode)).toBe(delay + IDLE_CHECK_INTERVAL_MS);
    }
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
      expect(
        shouldLockAfterIdle({ mode, lastActivityAt: now - delay + 1, now }),
        `${mode} must not lock early`,
      ).toBe(false);
      expect(shouldLockAfterIdle({ mode, lastActivityAt: now - delay, now }), `${mode} at the boundary`).toBe(true);
      expect(shouldLockAfterIdle({ mode, lastActivityAt: now - delay * 2, now }), `${mode} well past`).toBe(true);
    }
  });

  it('does not confuse the durations with each other', async () => {
    const { shouldLockAfterIdle } = await import('../lockPolicy');
    const now = 1_800_000_000_000;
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
    const src = gate();
    expect(src).toContain('subscribeLockMode');
  });

  it('uses the shared tick constant rather than a hardcoded interval', () => {
    const src = gate();
    expect(src).toContain('IDLE_CHECK_INTERVAL_MS');
    expect(src).not.toContain('}, 15_000);');
  });

  it('offers biometric unlock only when the customer enabled it AND the device can', () => {
    const src = gate();
    expect(src).toContain('checkBiometricAvailability');
    expect(src).toContain('biometricEnabled && biometricAvailable');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(code).not.toContain('biometricAvailable || biometricEnabled');
  });

  it('drops the backgrounded record when it decides NOT to lock', () => {
    const src = gate();
    const evaluate = src.slice(
      src.indexOf('const evaluateLock'),
      src.indexOf('* Evaluate once auth has resolved'),
    );
    expect(evaluate).toContain('clearBackgroundedAt');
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
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(__dirname, '../appLock.ts'), 'utf8');
    const write = src.slice(src.indexOf('export async function writeLockMode'));
    const body = write.slice(0, write.indexOf('\n}'));
    expect(body).toContain('preferenceStore.set');
    expect(body).toContain('lockModeListeners');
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
    const src = read('../../context/AuthContext.tsx');
    const init = src.slice(src.indexOf('const initAuth = async'), src.indexOf('const refreshUser'));
    expect(init).toContain('shouldClearStoredSession(err)');
    expect(init).not.toMatch(/catch\s*\{\s*await clearSession\(\);?\s*\}/);
  });

  it('reads the biometric preference independently of the profile request', () => {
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
    expect(body).not.toMatch(/if \(!response\.ok\) \{\s*\/\*[\s\S]*?\*\/\s*await clearBiometricToken/);
  });
});
