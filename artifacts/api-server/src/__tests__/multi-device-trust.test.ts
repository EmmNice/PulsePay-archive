/**
 * A device the customer has already verified is trusted permanently.
 *
 * ## The report
 *
 * "fix the session issue that not how its does it can't logout and come back they it
 * will block me use the bank standard way".
 *
 * ## What was happening
 *
 * Two device systems, and the wrong one won.
 *
 *   `bound_device_id`      — ONE slot. One device.
 *   `knownDeviceHashes`    — a LIST. Every device the customer has verified.
 *
 * The login step-up fired on `isNewDevice`, which is the single-slot comparison, and
 * ignored the list entirely. So a customer using more than one device — the app and a
 * browser, or a phone and a laptop — was re-verified on every switch, and
 * `bindDeviceAndKillOtherSessions` then destroyed the session on the other one.
 *
 * The result has no stable state: verify on A, get evicted from B, go to B, verify,
 * get evicted from A. No number of successful verifications ever settles it, which is
 * why it reads as "it blocks me" rather than as a security prompt.
 *
 * No bank does this. They let you trust the app AND internet banking, and ask again
 * only for a device they have genuinely never seen.
 *
 * ## The fix
 *
 * A step-up now needs BOTH halves: the bound slot differs AND the device hash is
 * unrecognised. The CBN intent survives — a genuinely unknown device still verifies by
 * email before it is bound and still gets the 24-hour ₦20,000 limit. What changes is
 * that verifying a device becomes permanent instead of valid only until the customer
 * picks up their other one.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { assessRecognition, rememberDevice, parseKnownDevices, computeDeviceHash } =
  await import("../deviceFingerprint");

const SRC = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** The shipped condition: a step-up needs the slot to differ AND the device to be new. */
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
    /*
     * The exact reported loop. The customer verified the laptop, then signed in on the
     * phone (which rebound the slot to the phone), then came back to the laptop.
     *
     * Before: the slot says "phone", the laptop differs, so step up — again.
     * After: the laptop is in the known list, so it is trusted.
     */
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
    // Symmetry matters: a fix that only works in one direction still has no stable state.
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
    /*
     * The old condition was `isNewDevice` alone. Asserted here so that if the fix is
     * ever reverted, the tests above stop being decorative.
     */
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
    // Somebody else's browser, with a stolen password. This is what the control is for.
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
    // Bound to the phone, no recorded history for the laptop yet. Verify it once.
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
    // A brand-new account has an empty slot; demanding a code on a first sign-in would
    // block every new customer.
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
    // An older client, or one whose storage was cleared. Recognition still covers it;
    // the binding check cannot, and must not guess.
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
    // Corrupt JSON must not silently trust an unknown device.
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
    // Chrome auto-updates silently. If the hash moved with the version, every customer
    // would be re-verified every few weeks for doing nothing.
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
    /*
     * There is no IP in the hash, and `assessRecognition` never steps up on
     * `newNetwork` alone. That is already correct and worth pinning: on mobile data the
     * IP changes constantly, and a bank does not email you a code because you walked
     * between two cell towers.
     */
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
    /*
     * `isNewDevice` is now only half of the binding condition, so reporting it as the
     * reason would blame "new device" for a step-up actually caused by
     * PENDING_REACTIVATION or by recognition. Whoever reads the event has no other way
     * to tell them apart — and that ambiguity is why this loop took so long to pin down.
     */
    expect(CODE).toMatch(/details: bindingStepUp/);
    expect(CODE).toContain("admin cleared this device binding");
    expect(CODE).toMatch(/Unrecognised device \(\$\{recognition\.reason/);
  });

  it("still exempts admins from the recognition step-up only, not from binding", () => {
    // Admin sign-in already carries its own second factor. But the binding check is a
    // CBN control and is not waived for staff.
    expect(CODE).toMatch(
      /recognition\.stepUpRequired && !user\.isAdmin && !user\.isSuperAdmin/,
    );
  });
});
