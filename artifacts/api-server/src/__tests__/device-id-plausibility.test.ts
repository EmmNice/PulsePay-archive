/**
 * A device id no client could have produced must never become an account's binding.
 *
 * ## The incident
 *
 * A customer could not withdraw from their card. Every signed money route answered "We could not
 * verify this device", and it had been failing for six days before anybody connected the two. The
 * account looked like this:
 *
 *     bound_device_id              = 'kiro-diagnostic-1'
 *     req_signing_secret_device_id = 'kiro-diagnostic-1'
 *     active_sessions.device_info  = 'KiroDiagnostic/1.0'
 *
 * A diagnostic login had been run against production with a hand-written device id.
 * `bindDeviceAndKillOtherSessions` accepted the string without question and did all three of the
 * things it is designed to do: overwrote the customer's real binding, issued the request-signing
 * secret to a device that does not exist, and deleted their other sessions. From that moment
 * `verifySignedRequest`'s device check failed on every transfer, card funding and card withdrawal.
 *
 * It was self-concealing too. The only remedy the app offers is "sign out and sign in again", and
 * because the binding still pointed at the phantom, a login from the real handset would have been
 * read as a new device taking over — email step-up plus the 24-hour ₦20,000 CBN ceiling.
 *
 * The trigger was a bad diagnostic. The DEFECT is that `deviceId` arrives in a request body and was
 * written to two columns, with a credential derived from it, without anyone asking whether it could
 * be real.
 *
 * ## What these tests protect
 *
 * The shapes are taken from the clients, not invented, so the risk worth guarding against is a
 * FALSE REJECT: refusing a legitimate device id would stop a real customer binding a real phone,
 * which is worse than the problem being fixed. Every shape below is traced to the line that emits it.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/*
 * `device-auth.ts` imports `./db`, which throws at module load without a DATABASE_URL. The function
 * under test is pure, so the connection is stubbed rather than provided — the same approach the
 * sibling `requestSigning.test.ts` takes, and it keeps this suite runnable with no environment.
 */
vi.mock("../db.js", () => ({ get db() { return {}; }, pool: {} }));
vi.mock("../db", () => ({ get db() { return {}; }, pool: {} }));

const { isPlausibleDeviceId } = await import("../device-auth.js");

const SRC = resolve(import.meta.dirname, "..");

describe("the id that caused the incident is refused", () => {
  it("refuses 'kiro-diagnostic-1'", () => {
    expect(isPlausibleDeviceId("kiro-diagnostic-1")).toBe(false);
  });

  it("refuses the family it belongs to — hand-written, hyphenated, word-shaped", () => {
    for (const id of [
      "kiro-diagnostic-2",
      "test-device",
      "my-phone",
      "device-1",
      "curl-test-1",
      "postman",
      "staging-device-01",
      "KiroDiagnostic/1.0",
    ]) {
      expect(isPlausibleDeviceId(id), id).toBe(false);
    }
  });

  it("refuses the shapes an attacker would reach for", () => {
    for (const id of [
      "",
      "   ",
      "a",
      "1",
      // Separators outside UUID positions: no client emits these.
      "aaaa-bbbb",
      "aa.bb.cc.dd.ee.ff",
      "aa_bb_cc_dd_ee_ff",
      "../../etc/passwd",
      "'; DROP TABLE users; --",
      "<script>alert(1)</script>",
      // Long enough to look serious, wrong alphabet.
      "!".repeat(40),
    ]) {
      expect(isPlausibleDeviceId(id), JSON.stringify(id)).toBe(false);
    }
  });

  it("refuses a non-string", () => {
    for (const v of [null, undefined, 0, 1, {}, [], true]) {
      expect(isPlausibleDeviceId(v), JSON.stringify(v)).toBe(false);
    }
  });
});

describe("every shape a real client sends is accepted", () => {
  /*
   * A false reject is the expensive failure here, so each case names the line it comes from.
   */
  it("mobile, hardware-anchored: sha256 hex", () => {
    // pulsepay-mobile/lib/api.ts — sha256("pulsepay-device-v1|<os>|<ssaid or idfv>"), hex.
    expect(isPlausibleDeviceId("a".repeat(64))).toBe(true);
    expect(isPlausibleDeviceId("3f7c1b9e04a2d85f6c0b1a2e3d4c5b6a7f8e9d0c1b2a3f4e5d6c7b8a9f0e1d2c")).toBe(
      true,
    );
    // Upper case too: the value is a hex digest and case is not ours to police.
    expect(isPlausibleDeviceId("A".repeat(64))).toBe(true);
  });

  it("web: crypto.randomUUID()", () => {
    // pulsepay-web/src/pages/Login.tsx
    expect(isPlausibleDeviceId("20661ca6-3e9e-424d-879a-7798a6792e05")).toBe(true);
    expect(isPlausibleDeviceId("247DA0BB-18FD-4814-9FE3-B48FD4A9EFF8")).toBe(true);
  });

  it("the SHORTEST id the legacy fallback can produce — the lockout this nearly caused", () => {
    /*
     * The floor was 12 and that would have locked people out.
     *
     * `Math.random().toString(36)` is normally `0.` plus eleven characters, but it is shorter
     * whenever the value has a short base36 form — `(0.5).toString(36)` is `"0.i"` — and trailing
     * zeros are dropped. So `Date.now().toString(36) + Math.random().toString(36).substring(2, 11)`
     * yields 15–17 characters almost always and as few as NINE in the worst case.
     *
     * Nine characters is a real customer with a real phone. Rejecting it means they cannot bind a
     * replacement handset, which is exactly the lockout this guard must never cause. Generated here
     * the way the client does rather than hardcoded, so the bound cannot drift away from it.
     */
    const worstMobile = Date.now().toString(36) + (0.5).toString(36).substring(2, 11);
    const worstWeb = (0.5).toString(36).slice(2) + Date.now().toString(36);
    expect(worstMobile.length).toBeLessThan(12);
    expect(isPlausibleDeviceId(worstMobile), worstMobile).toBe(true);
    expect(isPlausibleDeviceId(worstWeb), worstWeb).toBe(true);
  });

  it("every id both fallbacks produce across many samples", () => {
    // A statistical sweep alongside the worst case above: if the accepted range ever narrows, this
    // fails on ordinary values rather than only on the rare short one.
    for (let i = 0; i < 5000; i++) {
      const mobile = Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
      const web = Math.random().toString(36).slice(2) + Date.now().toString(36);
      expect(isPlausibleDeviceId(mobile), mobile).toBe(true);
      expect(isPlausibleDeviceId(web), web).toBe(true);
    }
  });

  it("the base36 fallback both clients keep", () => {
    /*
     * Mobile: `Date.now().toString(36) + Math.random().toString(36).substring(2, 11)`.
     * Web:    `Math.random().toString(36).slice(2) + Date.now().toString(36)`.
     *
     * `mtm41qervk98aktf4` is a real one, read out of production while diagnosing this — it is the
     * single most important case in this file, because rejecting it would lock out live accounts.
     */
    expect(isPlausibleDeviceId("mtm41qervk98aktf4")).toBe(true);
    expect(isPlausibleDeviceId("k3o0414enrimssu497j")).toBe(true);
    expect(isPlausibleDeviceId("abc123def456")).toBe(true);
  });

  it("tolerates surrounding whitespace, which some callers trim and some do not", () => {
    // The login handlers are inconsistent: one trims, another does not. Accepting either is
    // kinder than making the guard depend on which route you came through.
    expect(isPlausibleDeviceId("  mtm41qervk98aktf4  ")).toBe(true);
  });
});

describe("the guard is wired into BOTH paths that write a binding", () => {
  const deviceAuth = readFileSync(join(SRC, "device-auth.ts"), "utf8");

  /** Source with comments removed — the incident is described at length in prose here. */
  const code = deviceAuth.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("guards bindDeviceAndKillOtherSessions before it touches anything", () => {
    /*
     * Position matters more than presence. The refusal has to come before the UPDATE, the
     * session deletion and the secret issuance — a check that runs after any of them has already
     * done the damage it exists to prevent.
     */
    const fn = code.slice(code.indexOf("export async function bindDeviceAndKillOtherSessions"));
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const updateAt = fn.indexOf("bound_device_id =");
    const killAt = fn.indexOf("DELETE FROM sessions");
    const issueAt = fn.indexOf("issueSigningSecret");

    expect(guardAt, "no plausibility guard in bindDeviceAndKillOtherSessions").toBeGreaterThan(-1);
    for (const [name, at] of [["the binding UPDATE", updateAt], ["the session eviction", killAt], ["secret issuance", issueAt]] as const) {
      expect(at, name).toBeGreaterThan(guardAt);
    }
  });

  it("guards completeReactivation before the OTP is consumed", () => {
    /*
     * The more dangerous of the two: it rebinds, clears the CBN ceiling and deletes every session.
     * Refusing before the OTP is examined also means a correct code is not burned because of a
     * caller bug.
     */
    const fn = code.slice(
      code.indexOf("export async function completeReactivation"),
      code.indexOf("export async function bindDeviceAndKillOtherSessions"),
    );
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const otpAt = fn.indexOf("reactivation_otp");
    expect(guardAt, "no plausibility guard in completeReactivation").toBeGreaterThan(-1);
    expect(otpAt, "the OTP is read before the device id is validated").toBeGreaterThan(guardAt);
  });

  it("changes nothing when it refuses", () => {
    /*
     * The whole point. A refusal must behave exactly as "no device id was supplied" — a path the
     * callers already handle with `if (deviceId)` — so the login still succeeds and the account
     * keeps the binding it had. It must NOT clear the binding, because that would hand the next
     * caller an unprotected account.
     */
    const fn = code.slice(
      code.indexOf("export async function bindDeviceAndKillOtherSessions"),
      code.indexOf("export async function adminClearDeviceBinding"),
    );
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const returnAt = fn.indexOf("return { signingSecret: null }", guardAt);
    expect(returnAt).toBeGreaterThan(guardAt);
    // Nothing between the guard and its early return may write to the database.
    expect(fn.slice(guardAt, returnAt)).not.toMatch(/UPDATE|DELETE|db\.execute/);
  });

  it("records the refusal so a script pointed at production is visible", () => {
    // One of these means somebody is testing against live data; a run of them from one ip means
    // somebody is trying to pin accounts to a device id they chose.
    expect(code).toContain('logSecurityEvent("suspicious_device_binding"');
  });

  it("does not log the device id itself", () => {
    /*
     * A device id is a stable per-device identifier. The SHAPE is what tells an operator "this came
     * from a script"; the value would put a tracking id on an admin screen for no diagnostic gain.
     */
    const at = code.indexOf('logSecurityEvent("suspicious_device_binding"');
    const block = code.slice(at, at + 500);
    expect(block).toContain("length");
    expect(block).not.toMatch(/details:[^}]*\$\{deviceId\}/);
  });
});


describe("replacing a lost, sold or broken phone still works", () => {
  /*
   * The concern this section exists for, in the owner's words: "some may sell or lose or buy new
   * phone — do proper verification and don't get locked out."
   *
   * The product deliberately allows ONE device per account (a CBN anti-fraud rule), so a new handset
   * is always a device change and always has to prove itself. The proof is an email OTP, and the path
   * is: login from the new phone → `bindingStepUp` → `initiateReactivation` emails a code →
   * `completeReactivation` rebinds, issues a fresh signing secret and applies the 24-hour ₦20,000
   * ceiling.
   *
   * That path must stay open. These assertions are about the ways the plausibility guard could have
   * closed it.
   */
  const deviceAuth = readFileSync(join(SRC, "device-auth.ts"), "utf8");
  const localAuth = readFileSync(join(SRC, "localAuth.ts"), "utf8");

  it("a brand-new phone's hardware id is accepted", () => {
    /*
     * A fresh install has nothing stored, so it derives from the SSAID (Android) or IDFV (iOS) and
     * hashes it — a 64-character hex digest. A factory reset or a new handset produces a new one,
     * which is correct: it genuinely IS a new device.
     */
    const freshInstall = "9f".repeat(32);
    expect(freshInstall).toHaveLength(64);
    expect(isPlausibleDeviceId(freshInstall)).toBe(true);
  });

  it("an unrecognised device is NOT reported as a wrong code", () => {
    /*
     * The lockout mechanism worth naming. Every refusal from `completeReactivation` used to answer
     * "Verification code is invalid or has expired". If the device id were the problem, the customer
     * would retype a CORRECT code, be told it was wrong each time, exhaust their attempts and be
     * locked out of their own account with nothing to act on.
     *
     * So the two failures are now distinct, and the device one says plainly that the code was not
     * the problem.
     */
    expect(deviceAuth).toContain('reason: "unrecognised_device"');
    expect(localAuth).toContain("DEVICE_NOT_RECOGNISED");
    const at = localAuth.indexOf("DEVICE_NOT_RECOGNISED");
    const block = localAuth.slice(at, at + 420);
    expect(block).toMatch(/code was not the problem/i);
    expect(block).toMatch(/contact support/i);
  });

  it("refusing a device id never consumes the OTP", () => {
    /*
     * If it did, a caller bug would spend the customer's code and they would need a fresh login to
     * get another — turning our defect into their dead end. The guard therefore sits above the OTP
     * read, which `the guard is wired into BOTH paths` above asserts by position.
     */
    const fn = deviceAuth.slice(
      deviceAuth.indexOf("export async function completeReactivation"),
      deviceAuth.indexOf("export async function bindDeviceAndKillOtherSessions"),
    );
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const returnAt = fn.indexOf("return { success: false as const, reason:", guardAt);
    expect(returnAt).toBeGreaterThan(guardAt);
    // Nothing between the check and its return may touch the database or the attempt counter.
    expect(fn.slice(guardAt, returnAt)).not.toMatch(/UPDATE|reactivation_otp|tx\.execute/);
  });

  it("a refusal on the login path leaves the old binding intact rather than clearing it", () => {
    /*
     * The other half of not locking anybody out. If an implausible id caused the binding to be
     * CLEARED, the account would be left with no registered device — and the next caller to log in,
     * legitimate or not, would bind it with no email check at all. Leaving the existing binding
     * alone means the real phone keeps working and a replacement still has to prove itself by OTP.
     */
    const fn = deviceAuth.slice(
      deviceAuth.indexOf("export async function bindDeviceAndKillOtherSessions"),
      deviceAuth.indexOf("export async function adminClearDeviceBinding"),
    );
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const returnAt = fn.indexOf("return { signingSecret: null }", guardAt);
    expect(fn.slice(guardAt, returnAt)).not.toMatch(/bound_device_id\s*=\s*NULL/i);
  });

  it("support can still bind a device for somebody who cannot", () => {
    /*
     * The last resort, and it has to exist: a customer who has lost the phone AND cannot receive the
     * email is otherwise stuck for good. `adminClearDeviceBinding` clears the binding, revokes the
     * signing secret and sets PENDING_REACTIVATION, so the next login binds cleanly after
     * verification.
     */
    expect(deviceAuth).toContain("export async function adminClearDeviceBinding");
    const fn = deviceAuth.slice(deviceAuth.indexOf("export async function adminClearDeviceBinding"));
    expect(fn).toMatch(/revokeSigningSecret/);
    expect(fn).toMatch(/bound_device_id\s*=\s*NULL/i);
  });
});
