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
    localStorage.setItem(LOCK_MODE_STORAGE_KEY, "10min");
    expect(readLockMode()).toBe("15min");
    expect(localStorage.getItem(LOCK_MODE_STORAGE_KEY)).toBe("15min");
  });

  it("reports a summary consistent with the stored mode", () => {
    localStorage.setItem(LOCK_MODE_STORAGE_KEY, "30min");
    expect(lockModeSummary()).toBe("Locks after 30 mins");
  });
});

describe("elapsed background time decides the lock", () => {
  const now = 1_800_000_000_000;

  it("locks immediately when that is the chosen mode, past a ten-second glance", () => {
    // On web "Immediately" also locks the moment the tab is hidden (CustomerApp's onHidden); this is
    // the check made on return, which shares mobile's grace for a system dialog.
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: now - 10_000, now }),
    ).toBe(true);
    expect(
      shouldLockAfterBackground({ mode: "immediately", backgroundedAt: now - 500, now }),
    ).toBe(false);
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

  it("LOCKS when the tab was hidden but the hidden-at time was lost", () => {
    // This copy used to fail open. Not knowing how long the customer was away is a reason to ask
    // again. A page that was never hidden is kept unlocked by CustomerApp, which does not ask.
    expect(
      shouldLockAfterBackground({ mode: "1min", backgroundedAt: null, now }),
    ).toBe(true);
  });

  it("still locks when a long absence spans a page load", () => {
    markBackgrounded(now - 45 * MIN);
    const restored = readBackgroundedAt();
    expect(restored).toBe(now - 45 * MIN);
    expect(
      shouldLockAfterBackground({ mode: "30min", backgroundedAt: restored, now }),
    ).toBe(true);
  });

  it("locks when the clock has moved backwards, since the absence cannot be measured", () => {
    expect(
      shouldLockAfterBackground({ mode: "5min", backgroundedAt: now + 10 * MIN, now }),
    ).toBe(true);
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
    expect(lockAfterMs("something-else" as LockMode)).toBe(0);
  });
});

describe("a fresh page load is not mistaken for a lost timestamp", () => {
  it("CustomerApp only applies the fail-closed rule on return from a hide", () => {
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const src = fs.readFileSync(path.join(__dirname, "../../../CustomerApp.tsx"), "utf8");
    expect(src).toContain("if (backgroundedAt === null && !returningFromHide) return;");
    expect(src).toContain("evaluate(true);");
  });
});
