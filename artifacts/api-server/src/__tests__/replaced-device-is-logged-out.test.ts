/**
 * When a second phone takes over an account, the first one must actually be logged out.
 *
 * ## The gap
 *
 * "Kick out the OLD device" was implemented as `DELETE FROM sessions` plus `DELETE FROM
 * active_sessions`. On the mobile app that logs nobody out.
 *
 * The app authenticates with a BEARER token and holds a refresh token to mint more, and
 * `rotateRefreshToken` checks only the token row's own `rotated_at`, `revoked_at` and expiry — it
 * never asks whether the session still exists. A refresh family therefore outlives the session rows
 * entirely. `revokeAllFamiliesForUser` existed and nothing called it on a device change.
 *
 * So on the day somebody sells or loses a phone: the new handset binds, and the old one carries on.
 * Its access token keeps being renewed, so it can still read balances, statements and history, and
 * still spend on every money route that is not signature-protected — bills, airtime, data, vault.
 *
 * The four SIGNED routes did fail, but only by accident: there is one signing secret per account and
 * rebinding overwrites it, so the old device started failing the device check. A defence that
 * happens to cover four routes out of a dozen is not a logout.
 *
 * Two credentials survived that are worse than a session, because both are device-bound and the OLD
 * phone is exactly where they still work:
 *
 *   · `biometricTokenHash` — quick sign-in, a password-equivalent credential.
 *   · `txnBiometricTokenHash` — biometric payment approval, which stands in for the transfer PIN. A
 *     sold phone keeping the ability to approve debits without the PIN is the worst of the set.
 *
 * These assertions are on the source. The behaviour is "which revocations are called, and in what
 * order relative to the rebind", and both matter — a revocation that runs before the binding, or one
 * that is skipped when an earlier one throws, leaves the old device holding a live credential.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "..");
const read = (...p: string[]) => readFileSync(join(SRC, ...p), "utf8");

const deviceAuth = read("device-auth.ts");
/** Comments stripped: this file's prose quotes the very identifiers being asserted. */
const code = deviceAuth.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const between = (from: string, to: string) =>
  code.slice(code.indexOf(from), to ? code.indexOf(to) : undefined);

describe("the replaced device loses everything it was holding", () => {
  it("revokes the refresh families, which is what actually keeps it signed in", () => {
    /*
     * The heart of it. Deleting a session row does not stop a bearer client, because the refresh
     * token is checked against its own row and not against the session.
     */
    expect(code).toContain("revokeAllFamiliesForUser");
  });

  it("revokes biometric quick sign-in", () => {
    // Otherwise the replaced phone can sign straight back in without the password.
    expect(code).toContain("revokeBiometricToken");
  });

  it("revokes biometric PAYMENT approval", () => {
    // The one that stands in for the transfer PIN. A sold phone must not keep it.
    expect(code).toContain("revokeTxnBiometricToken");
  });

  it("does all three on an ordinary device rebind", () => {
    const fn = between(
      "export async function bindDeviceAndKillOtherSessions",
      "export async function adminClearDeviceBinding",
    );
    expect(fn).toContain("revokeCredentialsOfReplacedDevice");
  });

  it("does all three on a reactivation, which is the new-phone path", () => {
    const fn = between("export async function completeReactivation", "export async function bindDeviceAndKillOtherSessions");
    expect(fn).toContain("revokeCredentialsOfReplacedDevice");
  });

  it("revokes AFTER the new device is bound, never before", () => {
    /*
     * Ordering is load-bearing in the other direction from the plausibility guard. Revoking first
     * would mean a binding that then failed had logged the customer out of a device that is still
     * theirs, for nothing.
     */
    const fn = between(
      "export async function bindDeviceAndKillOtherSessions",
      "export async function adminClearDeviceBinding",
    );
    const bindAt = fn.indexOf("bound_device_id =");
    const revokeAt = fn.indexOf("revokeCredentialsOfReplacedDevice");
    expect(bindAt).toBeGreaterThan(-1);
    expect(revokeAt).toBeGreaterThan(bindAt);
  });

  it("keeps each revocation independent, so one failing does not skip the rest", () => {
    /*
     * Three separate try/catch blocks rather than one around all of them. The session deletes
     * immediately above are wrapped in a single `try {} catch {}`, and that shape is exactly how a
     * biometric revocation gets silently skipped whenever the thing before it throws.
     */
    const fn = between("async function revokeCredentialsOfReplacedDevice", "export function isPlausibleDeviceId");
    expect((fn.match(/try \{/g) ?? []).length).toBeGreaterThanOrEqual(3);
    for (const call of ["revokeAllFamiliesForUser", "revokeBiometricToken", "revokeTxnBiometricToken"]) {
      const at = fn.indexOf(call);
      expect(at, call).toBeGreaterThan(-1);
      // Each call sits inside its own guarded block: a `catch` follows before the next call starts.
      const rest = fn.slice(at);
      expect(rest.slice(0, rest.indexOf("try {") === -1 ? rest.length : rest.indexOf("try {"))).toContain("catch");
    }
  });

  it("never fails the login it is cleaning up after", () => {
    // Best-effort by design: a revocation failure must not undo a rebind that already committed.
    const fn = between("async function revokeCredentialsOfReplacedDevice", "export function isPlausibleDeviceId");
    expect(fn).not.toMatch(/\bthrow\b/);
  });
});

describe("the ₦20,000 ceiling fires on a real device change and not otherwise", () => {
  const localAuth = read("localAuth.ts");

  it("applies when a second phone takes over, or the account was cleared for reactivation", () => {
    expect(localAuth).toContain(
      'const cbnCeilingApplies = accountState === "PENDING_REACTIVATION" || bindingStepUp;',
    );
  });

  it("does NOT apply to a recognition step-up, which is the same phone on a new network", () => {
    /*
     * The distinction worth protecting. `recognitionStepUp` fires when the device is the bound one
     * but the network or fingerprint is unfamiliar — the customer has not switched phones, so
     * verifying them is right and fining them is not. It triggers the OTP and is deliberately absent
     * from the ceiling expression.
     */
    const at = localAuth.indexOf("const cbnCeilingApplies");
    const line = localAuth.slice(at, localAuth.indexOf("\n", at));
    expect(line).not.toContain("recognitionStepUp");
    // And it does still ask for the code.
    const guard = localAuth.slice(at, at + 260);
    expect(guard).toContain("recognitionStepUp");
  });
});

describe("a newly bound device is not exempt from anything", () => {
  const routes = read("routes", "routes.ts");

  it("the ceiling is enforced by the FRAUD ENGINE, so it cannot be bypassed separately", () => {
    /*
     * `reactivationLimitUntil` is read inside `fraud/engine.ts` as one of its rules, which means the
     * cap and fraud screening are the same gate. A route that runs the engine enforces both; there is
     * no way to be screened for fraud but not capped, or capped but not screened.
     */
    const engine = read("fraud", "engine.ts");
    expect(engine).toContain("reactivationLimitUntil");
  });

  it.each([
    ["transfer.internal"],
    ["transfer.external"],
    ["card.fund"],
    ["card.withdraw"],
    ["bill.airtime"],
    ["bill.data"],
    ["bill.electricity"],
    ["bill.cable"],
  ])("%s runs the fraud engine", (action) => {
    // Every money-out path, named the way the route names it. A newly bound device gets the same
    // screening as any other, which is the point: verification is not a waiver.
    expect(routes).toContain(`enforceFraudControls("${action}"`);
  });

  it.each([["transfer.internal"], ["transfer.external"], ["card.fund"], ["card.withdraw"]])(
    "%s also carries the KYC and compliance limit checks",
    (action) => {
      const at = routes.indexOf(`enforceFraudControls("${action}"`);
      const line = routes.slice(routes.lastIndexOf("app.post(", at), at);
      expect(line).toContain("enforceKycLimits");
      expect(line).toContain("enforceComplianceLimits");
    },
  );
});
