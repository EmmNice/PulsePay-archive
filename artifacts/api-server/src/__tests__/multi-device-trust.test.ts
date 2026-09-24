import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { assessRecognition, rememberDevice, parseKnownDevices, computeDeviceHash } =
  await import("../deviceFingerprint");

const SRC = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

function bindingStepUp(opts: {
  boundDeviceId: string | null;
  requestDeviceId: string | null;
  deviceHash: string;
  knownDeviceHashes: string | null;
  lastDeviceHash: string | null;
}): boolean {
  const isNewDevice = !!(
    opts.boundDeviceId &&
    opts.requestDeviceId &&
    opts.boundDeviceId !== opts.requestDeviceId
  );
  const recognition = assessRecognition({
    deviceHash: opts.deviceHash,
    ipPrefix: null,
    knownDeviceHashes: opts.knownDeviceHashes,
    lastDeviceHash: opts.lastDeviceHash,
    lastLoginIpPrefix: null,
    firstLogin: !opts.lastDeviceHash,
  });
  return isNewDevice && recognition.newDevice;
}

const PHONE = "hash-phone-aaaaaaaaaaaaaaaaaaaaaaaa";
const LAPTOP = "hash-laptop-bbbbbbbbbbbbbbbbbbbbbb";

describe("two devices can both be trusted", () => {
  it("does not re-verify a laptop that was verified before, after using the phone", () => {
    const known = rememberDevice(rememberDevice(null, LAPTOP), PHONE);
    expect(
      bindingStepUp({
        boundDeviceId: "device-phone",
        requestDeviceId: "device-laptop",
        deviceHash: LAPTOP,
        knownDeviceHashes: known,
        lastDeviceHash: PHONE,
      }),
    ).toBe(false);
  });

  it("does not re-verify the phone after going back to the laptop either", () => {
    const known = rememberDevice(rememberDevice(null, PHONE), LAPTOP);
    expect(
      bindingStepUp({
        boundDeviceId: "device-laptop",
        requestDeviceId: "device-phone",
        deviceHash: PHONE,
        knownDeviceHashes: known,
        lastDeviceHash: LAPTOP,
      }),
    ).toBe(false);
  });

  it("NEGATIVE CONTROL: the old single-slot rule stepped up in both cases", () => {
    const oldRule = (bound: string, requested: string) =>
      !!(bound && requested && bound !== requested);
    expect(oldRule("device-phone", "device-laptop")).toBe(true);
    expect(oldRule("device-laptop", "device-phone")).toBe(true);
  });

  it("remembers several devices, not just the last one", () => {
    const known = parseKnownDevices(
      rememberDevice(rememberDevice(rememberDevice(null, "a"), "b"), "c"),
    );
    expect(known).toContain("a");
    expect(known).toContain("b");
    expect(known).toContain("c");
  });
});

describe("a genuinely unknown device still verifies — CBN intent preserved", () => {
  it("steps up for a device never seen before", () => {
    expect(
      bindingStepUp({
        boundDeviceId: "device-phone",
        requestDeviceId: "device-attacker",
        deviceHash: "hash-attacker-cccccccccccccccccc",
        knownDeviceHashes: rememberDevice(null, PHONE),
        lastDeviceHash: PHONE,
      }),
    ).toBe(true);
  });

  it("steps up on a first login from a second device", () => {
    expect(
      bindingStepUp({
        boundDeviceId: "device-phone",
        requestDeviceId: "device-laptop",
        deviceHash: LAPTOP,
        knownDeviceHashes: rememberDevice(null, PHONE),
        lastDeviceHash: PHONE,
      }),
    ).toBe(true);
  });

  it("does not step up when no device is bound yet", () => {
    expect(
      bindingStepUp({
        boundDeviceId: null,
        requestDeviceId: "device-phone",
        deviceHash: PHONE,
        knownDeviceHashes: null,
        lastDeviceHash: null,
      }),
    ).toBe(false);
  });

  it("does not step up when the client sends no device id", () => {
    expect(
      bindingStepUp({
        boundDeviceId: "device-phone",
        requestDeviceId: null,
        deviceHash: LAPTOP,
        knownDeviceHashes: null,
        lastDeviceHash: PHONE,
      }),
    ).toBe(false);
  });

  it("a malformed known-devices column fails towards asking, not skipping", () => {
    expect(
      bindingStepUp({
        boundDeviceId: "device-phone",
        requestDeviceId: "device-laptop",
        deviceHash: LAPTOP,
        knownDeviceHashes: "{not json",
        lastDeviceHash: PHONE,
      }),
    ).toBe(true);
  });
});

describe("the device hash is stable across the things that should not matter", () => {
  it("survives a browser version bump", () => {
    const a = computeDeviceHash({
      deviceId: "d1",
      userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/126.0.0.0 Mobile Safari/537.36",
      acceptLanguage: "en-GB,en;q=0.9",
    });
    const b = computeDeviceHash({
      deviceId: "d1",
      userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/131.0.0.0 Mobile Safari/537.36",
      acceptLanguage: "en-GB,en;q=0.9",
    });
    expect(a).toBe(b);
  });

  it("differs for a different device id", () => {
    const a = computeDeviceHash({ deviceId: "d1", userAgent: "UA", acceptLanguage: "en" });
    const b = computeDeviceHash({ deviceId: "d2", userAgent: "UA", acceptLanguage: "en" });
    expect(a).not.toBe(b);
  });

  it("ignores the network entirely", () => {
    const r = assessRecognition({
      deviceHash: PHONE,
      ipPrefix: "102.89.44.0/24",
      knownDeviceHashes: rememberDevice(null, PHONE),
      lastDeviceHash: PHONE,
      lastLoginIpPrefix: "41.58.12.0/24",
      firstLogin: false,
    });
    expect(r.newNetwork).toBe(true);
    expect(r.stepUpRequired).toBe(false);
  });
});

describe("the shipped login path", () => {
  it("gates the step-up on both halves", () => {
    expect(CODE).toMatch(/const bindingStepUp = isNewDevice && recognition\.newDevice;/);
  });

  it("uses bindingStepUp, not isNewDevice, in the trigger", () => {
    expect(CODE).toMatch(
      /accountState === "PENDING_REACTIVATION" \|\| bindingStepUp \|\| recognitionStepUp/,
    );
    expect(CODE).not.toMatch(/\|\| isNewDevice \|\|/);
  });

  it("names which of the three checks fired, in the security event", () => {
    expect(CODE).toMatch(/details: bindingStepUp/);
    expect(CODE).toContain("admin cleared this device binding");
    expect(CODE).toMatch(/Unrecognised device \(\$\{recognition\.reason/);
  });

  it("still exempts admins from the recognition step-up only, not from binding", () => {
    expect(CODE).toMatch(
      /recognition\.stepUpRequired && !user\.isAdmin && !user\.isSuperAdmin/,
    );
  });
});
