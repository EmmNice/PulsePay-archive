import { describe, it, expect } from "vitest";

import { readLockDays, VAULT_MAX_LOCK_DAYS } from "../policy.js";

const days = (raw: unknown) => readLockDays(raw);

describe("the periods the clients actually offer", () => {
  it("accepts every preset on both clients", () => {
    for (const d of [0, 7, 14, 21, 30, 90, 180]) {
      expect(days(d), String(d)).toEqual({ days: d });
    }
  });

  it("accepts an arbitrary day count inside the ceiling, which is the point of a calendar", () => {
    for (const d of [1, 47, 200, VAULT_MAX_LOCK_DAYS]) {
      expect(days(d), String(d)).toEqual({ days: d });
    }
  });

  it("treats an absent period as flexible rather than as an error", () => {
    for (const raw of [undefined, null, ""]) {
      expect(days(raw), String(raw)).toEqual({ days: 0 });
    }
  });
});

describe("it refuses rather than silently downgrading", () => {
  it("rejects a period beyond the ceiling instead of locking for centuries", () => {
    const result = days(1_000_000);
    expect("error" in result).toBe(true);
    expect((result as { error: string }).error).toContain(String(VAULT_MAX_LOCK_DAYS));
  });

  it("rejects one day past the ceiling, so the boundary is where it says it is", () => {
    expect(days(VAULT_MAX_LOCK_DAYS)).toEqual({ days: VAULT_MAX_LOCK_DAYS });
    expect("error" in days(VAULT_MAX_LOCK_DAYS + 1)).toBe(true);
  });

  it("rejects a negative period, which used to create an unlocked vault in silence", () => {
    const result = days(-30);
    expect("error" in result).toBe(true);
  });

  it("rejects a fraction of a day", () => {
    expect("error" in days(30.5)).toBe(true);
  });

  it("rejects text, which used to create an unlocked vault in silence", () => {
    for (const raw of ["soon", "thirty", "30 days", {}, []]) {
      expect("error" in days(raw), JSON.stringify(raw)).toBe(true);
    }
  });

  it("rejects a trailing-garbage number rather than reading the leading digits", () => {
    expect("error" in days("30abc")).toBe(true);
  });

  it("rejects the non-finite values arithmetic produces", () => {
    for (const raw of [NaN, Infinity, -Infinity]) {
      expect("error" in days(raw), String(raw)).toBe(true);
    }
  });

  it("accepts a clean numeric string, since JSON bodies are not always typed", () => {
    expect(days("30")).toEqual({ days: 30 });
    expect(days(" 30 ")).toEqual({ days: 30 });
  });
});

describe("the ceiling itself", () => {
  it("is a year, and comfortably above the longest preset", () => {
    expect(VAULT_MAX_LOCK_DAYS).toBe(365);
    expect(VAULT_MAX_LOCK_DAYS).toBeGreaterThan(180);
  });
});
