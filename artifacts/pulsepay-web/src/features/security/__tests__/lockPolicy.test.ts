/**
 * App-lock policy tests.
 *
 * The rule under test is `shouldLockAfterBackground`, deliberately pure so it can
 * be checked without simulating a browser lifecycle. Two things are being
 * protected:
 *
 *   1. Every option the settings screen OFFERS is actually HONOURED. The previous
 *      arrangement had the option list in one file and the mode-to-milliseconds
 *      mapping in another, with nothing tying them together, so an option could be
 *      offered and silently do nothing. The parity test below fails if the two
 *      ever drift again.
 *
 *   2. Elapsed background time is measured from a real timestamp. The old
 *      implementation kept it in a React ref, so it was lost on reload: select
 *      "After 30 minutes", background the app, close the tab, return an hour
 *      later, and it opened unlocked. The timed modes protected the customer only
 *      while the page stayed loaded — i.e. only when they had not actually left.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  DEFAULT_LOCK_MODE,
  HIDDEN_AT_STORAGE_KEY,
  LOCK_MODE_STORAGE_KEY,
  LOCK_OPTIONS,
  clearBackgrounded,
  lockAfterMs,
  lockModeSummary,
  markBackgrounded,
  readBackgroundedAt,
  readLockMode,
  shouldLockAfterBackground,
  type LockMode,
} from "../lockPolicy";

const MIN = 60_000;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe("the offered options are the honoured options", () => {
  it("maps every option in the UI list to a defined policy", () => {
    // The regression guard. An option added to LOCK_OPTIONS without a case in
    // lockAfterMs would previously have appeared in the UI and done nothing.
    for (const opt of LOCK_OPTIONS) {
      const ms = lockAfterMs(opt.value);
      if (opt.value === "never") expect(ms).toBeNull();
      else expect(typeof ms).toBe("number");
    }
  });

  it("offers the five timings the security brief requires, plus Never", () => {
    expect(LOCK_OPTIONS.map((o) => o.value)).toEqual([
      "immediately", "1min", "5min", "15min", "30min", "never",
    ]);
  });

  it("converts each timing to the right number of milliseconds", () => {
    expect(lockAfterMs("immediately")).toBe(0);
    expect(lockAfterMs("1min")).toBe(1 * MIN);
    expect(lockAfterMs("5min")).toBe(5 * MIN);
    expect(lockAfterMs("15min")).toBe(15 * MIN);
    expect(lockAfterMs("30min")).toBe(30 * MIN);
    expect(lockAfterMs("never")).toBeNull();
  });

  it("gives every option a distinct summary for the Security centre row", () => {
    const summaries = LOCK_OPTIONS.map((o) => o.summary);
    expect(new Set(summaries).size).toBe(summaries.length);
  });
});

describe("reading the stored preference", () => {
  it("defaults to the most secure option when nothing is stored", () => {
    expect(readLockMode()).toBe("immediately");
    expect(DEFAULT_LOCK_MODE).toBe("immediately");
  });

  it("falls back to the default rather than trusting an unknown value", () => {
    localStorage.setItem(LOCK_MODE_STORAGE_KEY, "wheneverIFeelLikeIt");
    expect(readLockMode()).toBe("immediately");
  });

  it("migrates the retired 10-minute option to the nearest survivor", () => {
    // Silently resetting these customers to the default would change a security
    // preference they deliberately chose, without telling them.
    localStorage.setItem(LOCK_MODE_STORAGE_KEY, "10min");
    expect(readLockMode()).toBe("15min");
    // Migration is persisted, so it happens once rather than on every read.
    expect(localStorage.getItem(LOCK_MODE_STORAGE_KEY)).toBe("15min");
  });

  it("reports a summary consistent with the stored mode", () => {
    localStorage.setItem(LOCK_MODE_STORAGE_KEY, "30min");
    expect(lockModeSummary()).toBe("Locks after 30 mins");
  });
});

describe("elapsed background time decides the lock", () => {
  const now = 1_800_000_000_000;

  it("locks immediately when that is the chosen mode", () => {
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: now, now }),
    ).toBe(true);
  });

  it("does not lock before the configured period has elapsed", () => {
    expect(
      shouldLockAfterBackground({ mode: "15min", backgroundedAt: now - 14 * MIN, now }),
    ).toBe(false);
  });

  it("locks once the configured period has elapsed", () => {
    expect(
      shouldLockAfterBackground({ mode: "15min", backgroundedAt: now - 15 * MIN, now }),
    ).toBe(true);
    expect(
      shouldLockAfterBackground({ mode: "30min", backgroundedAt: now - 31 * MIN, now }),
    ).toBe(true);
  });

  it("never locks in Never mode, however long the absence", () => {
    expect(
      shouldLockAfterBackground({ mode: "never", backgroundedAt: now - 365 * 24 * 60 * MIN, now }),
    ).toBe(false);
  });

  it("does not lock when the app was never backgrounded", () => {
    // Someone reading continuously must not be interrupted.
    expect(
      shouldLockAfterBackground({ mode: "1min", backgroundedAt: null, now }),
    ).toBe(false);
  });

  it("still locks when a long absence spans a page load", () => {
    // The case the old in-memory ref could not express, and the reason the
    // timestamp is persisted outside the tab.
    markBackgrounded(now - 45 * MIN);
    const restored = readBackgroundedAt();
    expect(restored).toBe(now - 45 * MIN);
    expect(
      shouldLockAfterBackground({ mode: "30min", backgroundedAt: restored, now }),
    ).toBe(true);
  });

  it("tolerates a clock that has moved backwards", () => {
    // NTP correction or a manually changed device clock must not produce a
    // negative elapsed time that silently disables the lock forever.
    expect(
      shouldLockAfterBackground({ mode: "5min", backgroundedAt: now + 10 * MIN, now }),
    ).toBe(false);
  });
});

describe("the persisted timestamp", () => {
  it("survives being written and read back", () => {
    markBackgrounded(1234567890);
    expect(localStorage.getItem(HIDDEN_AT_STORAGE_KEY)).toBe("1234567890");
    expect(readBackgroundedAt()).toBe(1234567890);
  });

  it("is cleared on unlock, so the next session starts fresh", () => {
    markBackgrounded();
    clearBackgrounded();
    expect(readBackgroundedAt()).toBeNull();
  });

  it("ignores a corrupted value instead of locking on NaN", () => {
    localStorage.setItem(HIDDEN_AT_STORAGE_KEY, "not-a-number");
    expect(readBackgroundedAt()).toBeNull();
  });
});

describe("unknown modes fail secure", () => {
  it("treats an unrecognised mode as lock-immediately", () => {
    // Reached only if a stored value bypasses readLockMode(). A default of
    // "never" here would turn a corrupted preference into no lock at all.
    expect(lockAfterMs("something-else" as LockMode)).toBe(0);
  });
});
