/**
 * A lock period is validated, not coerced.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What `POST /api/vault/create` used to do
 *
 *     const lockUntil = lockDays > 0 ? new Date(Date.now() + lockDays * 86400000) : undefined;
 *
 * No validation of any kind. Once a vault is locked the only route back to the money is the 2.5%
 * early-break penalty, and vaults pay no interest — so there is nothing on the other side of the
 * scale to weigh a mistake against.
 *
 * Two distinct failures, in opposite directions:
 *
 *   - Anything that was not a positive number made `> 0` false, so the vault was created UNLOCKED
 *     and the customer was told nothing. They asked for a commitment and silently did not get one.
 *   - A large number was accepted in full. `lockDays: 1000000` is a storable date in the year 4700.
 *
 * That was survivable while the clients offered four fixed choices. It stops being survivable the
 * moment a calendar picker can send any number of days, which is what these tests were written for.
 */
import { describe, it, expect } from "vitest";

import { readLockDays, VAULT_MAX_LOCK_DAYS } from "../policy.js";

/** Narrowing helper, so a failed expectation reads as the value rather than as a type error. */
const days = (raw: unknown) => readLockDays(raw);

describe("the periods the clients actually offer", () => {
  it("accepts every preset on both clients", () => {
    // pulsepay-mobile/lib/vaultLogic.ts LOCK_OPTIONS and pulsepay-web Vault.tsx LOCK_OPTIONS.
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
    /*
     * Flexible is a real product, and it is what every vault created before `lockDays` was wired
     * up on mobile actually is. Rejecting the absence would break the older clients still sending
     * nothing.
     */
    for (const raw of [undefined, null, ""]) {
      expect(days(raw), String(raw)).toEqual({ days: 0 });
    }
  });
});

describe("it refuses rather than silently downgrading", () => {
  it("rejects a period beyond the ceiling instead of locking for centuries", () => {
    const result = days(1_000_000);
    expect("error" in result).toBe(true);
    // The message names the limit, so the customer knows what to pick instead.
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
    /*
     * `30.5` produced a lock expiring at an arbitrary hour. Not dangerous on its own, but a lock
     * whose expiry cannot be stated as a date cannot be described honestly to the customer.
     */
    expect("error" in days(30.5)).toBe(true);
  });

  it("rejects text, which used to create an unlocked vault in silence", () => {
    for (const raw of ["soon", "thirty", "30 days", {}, []]) {
      expect("error" in days(raw), JSON.stringify(raw)).toBe(true);
    }
  });

  it("rejects a trailing-garbage number rather than reading the leading digits", () => {
    /*
     * `parseInt("30abc")` is 30. `Number("30abc")` is NaN, which is why the implementation uses
     * `Number` — a value we do not understand must not be half-understood.
     */
    expect("error" in days("30abc")).toBe(true);
  });

  it("rejects the non-finite values arithmetic produces", () => {
    for (const raw of [NaN, Infinity, -Infinity]) {
      expect("error" in days(raw), String(raw)).toBe(true);
    }
  });

  it("accepts a clean numeric string, since JSON bodies are not always typed", () => {
    // This one worked before by luck: `"30" > 0` is true. Now it works on purpose.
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
