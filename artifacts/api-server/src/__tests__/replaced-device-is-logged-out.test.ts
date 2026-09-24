import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "..");
const read = (...p: string[]) => readFileSync(join(SRC, ...p), "utf8");

const deviceAuth = read("device-auth.ts");
const code = deviceAuth.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const between = (from: string, to: string) =>
  code.slice(code.indexOf(from), to ? code.indexOf(to) : undefined);

describe("the replaced device loses everything it was holding", () => {
  it("revokes the refresh families, which is what actually keeps it signed in", () => {
    expect(code).toContain("revokeAllFamiliesForUser");
  });

  it("revokes biometric quick sign-in", () => {
    expect(code).toContain("revokeBiometricToken");
  });

  it("revokes biometric PAYMENT approval", () => {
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
    const fn = between("async function revokeCredentialsOfReplacedDevice", "export function isPlausibleDeviceId");
    expect((fn.match(/try \{/g) ?? []).length).toBeGreaterThanOrEqual(3);
    for (const call of ["revokeAllFamiliesForUser", "revokeBiometricToken", "revokeTxnBiometricToken"]) {
      const at = fn.indexOf(call);
      expect(at, call).toBeGreaterThan(-1);
      const rest = fn.slice(at);
      expect(rest.slice(0, rest.indexOf("try {") === -1 ? rest.length : rest.indexOf("try {"))).toContain("catch");
    }
  });

  it("never fails the login it is cleaning up after", () => {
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
    const at = localAuth.indexOf("const cbnCeilingApplies");
    const line = localAuth.slice(at, localAuth.indexOf("\n", at));
    expect(line).not.toContain("recognitionStepUp");
    const guard = localAuth.slice(at, at + 260);
    expect(guard).toContain("recognitionStepUp");
  });
});

describe("a newly bound device is not exempt from anything", () => {
  const routes = read("routes", "routes.ts");

  it("the ceiling is enforced by the FRAUD ENGINE, so it cannot be bypassed separately", () => {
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
