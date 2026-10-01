import { describe, expect, it } from "vitest";

import {
  LOCK_MODES,
  TRANSIENT_ABSENCE_GRACE_MS,
  idleLockDelayFor,
  isLockMode,
  lockDelayFor,
  shouldLockAfterBackground,
  shouldLockAfterIdle,
  type LockMode,
} from "../index";

const MIN = 60_000;
const now = 1_800_000_000_000;

describe("returning from the background", () => {
  it("locks once the chosen period has passed", () => {
    expect(shouldLockAfterBackground({ mode: "15min", backgroundedAt: now - 15 * MIN, now })).toBe(true);
  });

  it("does not lock before it", () => {
    expect(shouldLockAfterBackground({ mode: "15min", backgroundedAt: now - 14 * MIN, now })).toBe(false);
  });

  it("never locks under 'never'", () => {
    expect(shouldLockAfterBackground({ mode: "never", backgroundedAt: now - 999 * MIN, now })).toBe(false);
    expect(shouldLockAfterBackground({ mode: "never", backgroundedAt: null, now })).toBe(false);
  });

  it("ignores a glance at a system dialog, even under 'immediately'", () => {
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: now - TRANSIENT_ABSENCE_GRACE_MS + 1, now }),
    ).toBe(false);
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: now - TRANSIENT_ABSENCE_GRACE_MS, now }),
    ).toBe(true);
  });
});

describe("it fails closed when it cannot tell how long the customer was away", () => {
  it("locks when the backgrounded-at time is missing", () => {
    // Web's copy did not: a lost timestamp meant "stay unlocked".
    expect(shouldLockAfterBackground({ mode: "30min", backgroundedAt: null, now })).toBe(true);
  });

  it("locks when the clock moved backwards", () => {
    expect(shouldLockAfterBackground({ mode: "5min", backgroundedAt: now + 10 * MIN, now })).toBe(true);
  });

  it("treats an unrecognised mode as lock-immediately, not as never", () => {
    const corrupt = "something-else" as LockMode;
    expect(isLockMode(corrupt)).toBe(false);
    expect(lockDelayFor(corrupt)).toBe(0);
    expect(shouldLockAfterBackground({ mode: corrupt, backgroundedAt: now - 10 * MIN, now })).toBe(true);
  });
});

describe("idle lock", () => {
  it("locks an app left open and untouched past the chosen period", () => {
    expect(shouldLockAfterIdle({ mode: "5min", lastActivityAt: now - 5 * MIN, now })).toBe(true);
    expect(shouldLockAfterIdle({ mode: "5min", lastActivityAt: now - 4 * MIN, now })).toBe(false);
  });

  it("does not idle-lock under 'immediately' or 'never'", () => {
    expect(idleLockDelayFor("immediately")).toBeNull();
    expect(idleLockDelayFor("never")).toBeNull();
  });
});

describe("the modes", () => {
  it("offers immediately and never, and a delay for every other mode", () => {
    expect(LOCK_MODES).toContain("immediately");
    expect(LOCK_MODES).toContain("never");
    for (const mode of LOCK_MODES) {
      if (mode === "never") expect(lockDelayFor(mode)).toBeNull();
      else expect(lockDelayFor(mode), mode).toBeGreaterThanOrEqual(0);
    }
  });
});
