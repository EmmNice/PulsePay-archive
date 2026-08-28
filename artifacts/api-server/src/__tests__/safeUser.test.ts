/**
 * User sanitisation guard.
 *
 * WHY A TEST AND NOT JUST A LONGER LIST
 *
 * safeUser.ts exists because sanitisation used to be a copy-pasted destructure at
 * ten call sites, which leaked the admin OTP. It replaced that with one denylist —
 * but a denylist still depends on someone remembering to extend it when a column is
 * added, and twice they did not:
 *
 *   ninEncrypted      — KYC ciphertext, shipped on every login response while
 *                       bvnEncrypted right next to it was correctly stripped.
 *   reactivationOtp   — the code required to bind a new device, readable by anyone
 *                       already holding a session. The same bug as adminOtpCode,
 *                       in a second factor added later.
 *
 * Both were found by reading a live response body, not by reading the file. So the
 * list is now enforced rather than trusted: any users column whose name suggests a
 * credential must be either denied or explicitly allowlisted with a reason. Adding
 * a secret column and forgetting about it now fails here instead of shipping.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SECRET_USER_FIELDS, NON_SECRET_SENSITIVE_LOOKING, toSafeUser } from "../safeUser";

/** Column names on the users table, read from the schema source. */
function usersColumns(): string[] {
  const src = readFileSync(
    join(import.meta.dirname, "../../../../lib/db/src/schema/models/auth.ts"),
    "utf8",
  );
  // Only the users table, which ends at the first closing paren of pgTable.
  const start = src.indexOf("export const users = pgTable");
  expect(start).toBeGreaterThan(-1);
  const body = src.slice(start, src.indexOf("\n);", start));
  return [...body.matchAll(/^\s{2}([a-zA-Z][a-zA-Z0-9]*):\s*(?:varchar|text|integer|boolean|timestamp|jsonb)\(/gm)]
    .map((m) => m[1]!);
}

const SENSITIVE_NAME = /hash|encrypted|otp|token|secret|pin|device|password/i;

describe("the denylist is exhaustive, not aspirational", () => {
  it("finds the users table and a plausible number of columns", () => {
    // Guards the parser itself: if this regex silently matched nothing, every
    // assertion below would pass while checking nothing at all.
    const cols = usersColumns();
    expect(cols.length).toBeGreaterThan(30);
    expect(cols).toContain("passwordHash");
    expect(cols).toContain("email");
  });

  it("accounts for every sensitive-looking column", () => {
    const denied = new Set<string>(SECRET_USER_FIELDS);
    const allowed = new Set<string>(NON_SECRET_SENSITIVE_LOOKING);
    const unaccounted = usersColumns()
      .filter((c) => SENSITIVE_NAME.test(c))
      .filter((c) => !denied.has(c) && !allowed.has(c));

    expect(
      unaccounted,
      `These users columns look like credentials but are neither stripped by ` +
        `SECRET_USER_FIELDS nor listed in NON_SECRET_SENSITIVE_LOOKING. Add each to ` +
        `one or the other — the denylist is what stops them reaching a browser.`,
    ).toEqual([]);
  });
});

describe("the two columns that actually leaked", () => {
  const row = {
    id: "u1",
    email: "ada@example.com",
    passwordHash: "$2a$12$hash",
    transferPinHash: "$2a$12$pin",
    bvnEncrypted: "enc:bvn",
    ninEncrypted: "enc:nin",
    adminOtpCode: "123456",
    reactivationOtp: "654321",
    reactivationOtpExpiresAt: new Date(),
    reactivationOtpAttempts: 2,
    boundDeviceId: "device-abc",
    forcesPinReset: false,
  };

  it("strips the NIN ciphertext", () => {
    const safe = toSafeUser(row);
    expect(safe).not.toHaveProperty("ninEncrypted");
    // Replaced by a presence flag, so UI that needs to know keeps working.
    expect(safe.ninOnFile).toBe(true);
  });

  it("strips the device-reactivation OTP and its attempt counter", () => {
    const safe = toSafeUser(row);
    expect(safe).not.toHaveProperty("reactivationOtp");
    expect(safe).not.toHaveProperty("reactivationOtpExpiresAt");
    // The counter tells an attacker how much budget is left.
    expect(safe).not.toHaveProperty("reactivationOtpAttempts");
  });

  it("strips every credential and leaves no value behind", () => {
    const safe = toSafeUser(row);
    const serialised = JSON.stringify(safe);
    for (const secret of ["$2a$12$hash", "$2a$12$pin", "enc:bvn", "enc:nin", "123456", "654321", "device-abc"]) {
      expect(serialised).not.toContain(secret);
    }
  });

  it("still returns the presence flags the UI depends on", () => {
    const safe = toSafeUser(row);
    expect(safe.hasPin).toBe(true);
    expect(safe.pinReady).toBe(true);
    expect(safe.hasPassword).toBe(true);
    expect(safe.bvnOnFile).toBe(true);
    expect(safe.email).toBe("ada@example.com");
  });

  it("reports pinReady false while a PIN reset is being forced", () => {
    const safe = toSafeUser({ ...row, forcesPinReset: true });
    expect(safe.hasPin).toBe(true);
    expect(safe.pinReady).toBe(false);
  });

  it("survives a null user rather than throwing on a logged-out path", () => {
    expect(toSafeUser(null as any)).toBeNull();
  });
});
