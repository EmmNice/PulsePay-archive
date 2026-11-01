import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../db.js", () => ({ get db() { return {}; }, pool: {} }));
vi.mock("../db", () => ({ get db() { return {}; }, pool: {} }));

const { isPlausibleDeviceId } = await import("../device-auth.js");

const SRC = resolve(import.meta.dirname, "..");

describe("the id that caused the incident is refused", () => {
  it("refuses 'manual-diagnostic-1'", () => {
    expect(isPlausibleDeviceId("manual-diagnostic-1")).toBe(false);
  });

  it("refuses the family it belongs to — hand-written, hyphenated, word-shaped", () => {
    for (const id of [
      "manual-diagnostic-2",
      "test-device",
      "my-phone",
      "device-1",
      "curl-test-1",
      "postman",
      "staging-device-01",
      "ManualDiagnostic/1.0",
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
      "aaaa-bbbb",
      "aa.bb.cc.dd.ee.ff",
      "aa_bb_cc_dd_ee_ff",
      "../../etc/passwd",
      "'; DROP TABLE users; --",
      "<script>alert(1)</script>",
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
  it("mobile, hardware-anchored: sha256 hex", () => {
    expect(isPlausibleDeviceId("a".repeat(64))).toBe(true);
    expect(isPlausibleDeviceId("3f7c1b9e04a2d85f6c0b1a2e3d4c5b6a7f8e9d0c1b2a3f4e5d6c7b8a9f0e1d2c")).toBe(
      true,
    );
    expect(isPlausibleDeviceId("A".repeat(64))).toBe(true);
  });

  it("web: crypto.randomUUID()", () => {
    expect(isPlausibleDeviceId("20661ca6-3e9e-424d-879a-7798a6792e05")).toBe(true);
    expect(isPlausibleDeviceId("247DA0BB-18FD-4814-9FE3-B48FD4A9EFF8")).toBe(true);
  });

  it("the SHORTEST id the legacy fallback can produce — the lockout this nearly caused", () => {
    const worstMobile = Date.now().toString(36) + (0.5).toString(36).substring(2, 11);
    const worstWeb = (0.5).toString(36).slice(2) + Date.now().toString(36);
    expect(worstMobile.length).toBeLessThan(12);
    expect(isPlausibleDeviceId(worstMobile), worstMobile).toBe(true);
    expect(isPlausibleDeviceId(worstWeb), worstWeb).toBe(true);
  });

  it("every id both fallbacks produce across many samples", () => {
    for (let i = 0; i < 5000; i++) {
      const mobile = Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
      const web = Math.random().toString(36).slice(2) + Date.now().toString(36);
      expect(isPlausibleDeviceId(mobile), mobile).toBe(true);
      expect(isPlausibleDeviceId(web), web).toBe(true);
    }
  });

  it("the base36 fallback both clients keep", () => {
    expect(isPlausibleDeviceId("mtm41qervk98aktf4")).toBe(true);
    expect(isPlausibleDeviceId("k3o0414enrimssu497j")).toBe(true);
    expect(isPlausibleDeviceId("abc123def456")).toBe(true);
  });

  it("tolerates surrounding whitespace, which some callers trim and some do not", () => {
    expect(isPlausibleDeviceId("  mtm41qervk98aktf4  ")).toBe(true);
  });
});

describe("the guard is wired into BOTH paths that write a binding", () => {
  const deviceAuth = readFileSync(join(SRC, "device-auth.ts"), "utf8");

  const code = deviceAuth.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("guards bindDeviceAndKillOtherSessions before it touches anything", () => {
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
    const fn = code.slice(
      code.indexOf("export async function bindDeviceAndKillOtherSessions"),
      code.indexOf("export async function adminClearDeviceBinding"),
    );
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const returnAt = fn.indexOf("return { signingSecret: null }", guardAt);
    expect(returnAt).toBeGreaterThan(guardAt);
    expect(fn.slice(guardAt, returnAt)).not.toMatch(/UPDATE|DELETE|db\.execute/);
  });

  it("records the refusal so a script pointed at production is visible", () => {
    expect(code).toContain('logSecurityEvent("suspicious_device_binding"');
  });

  it("does not log the device id itself", () => {
    const at = code.indexOf('logSecurityEvent("suspicious_device_binding"');
    const block = code.slice(at, at + 500);
    expect(block).toContain("length");
    expect(block).not.toMatch(/details:[^}]*\$\{deviceId\}/);
  });
});

describe("replacing a lost, sold or broken phone still works", () => {
  const deviceAuth = readFileSync(join(SRC, "device-auth.ts"), "utf8");
  const localAuth = readFileSync(join(SRC, "localAuth.ts"), "utf8");

  it("a brand-new phone's hardware id is accepted", () => {
    const freshInstall = "9f".repeat(32);
    expect(freshInstall).toHaveLength(64);
    expect(isPlausibleDeviceId(freshInstall)).toBe(true);
  });

  it("an unrecognised device is NOT reported as a wrong code", () => {
    expect(deviceAuth).toContain('reason: "unrecognised_device"');
    expect(localAuth).toContain("DEVICE_NOT_RECOGNISED");
    const at = localAuth.indexOf("DEVICE_NOT_RECOGNISED");
    const block = localAuth.slice(at, at + 420);
    expect(block).toMatch(/code was not the problem/i);
    expect(block).toMatch(/contact support/i);
  });

  it("refusing a device id never consumes the OTP", () => {
    const fn = deviceAuth.slice(
      deviceAuth.indexOf("export async function completeReactivation"),
      deviceAuth.indexOf("export async function bindDeviceAndKillOtherSessions"),
    );
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const returnAt = fn.indexOf("return { success: false as const, reason:", guardAt);
    expect(returnAt).toBeGreaterThan(guardAt);
    expect(fn.slice(guardAt, returnAt)).not.toMatch(/UPDATE|reactivation_otp|tx\.execute/);
  });

  it("a refusal on the login path leaves the old binding intact rather than clearing it", () => {
    const fn = deviceAuth.slice(
      deviceAuth.indexOf("export async function bindDeviceAndKillOtherSessions"),
      deviceAuth.indexOf("export async function adminClearDeviceBinding"),
    );
    const guardAt = fn.indexOf("isPlausibleDeviceId");
    const returnAt = fn.indexOf("return { signingSecret: null }", guardAt);
    expect(fn.slice(guardAt, returnAt)).not.toMatch(/bound_device_id\s*=\s*NULL/i);
  });

  it("support can still bind a device for somebody who cannot", () => {
    expect(deviceAuth).toContain("export async function adminClearDeviceBinding");
    const fn = deviceAuth.slice(deviceAuth.indexOf("export async function adminClearDeviceBinding"));
    expect(fn).toMatch(/revokeSigningSecret/);
    expect(fn).toMatch(/bound_device_id\s*=\s*NULL/i);
  });
});
