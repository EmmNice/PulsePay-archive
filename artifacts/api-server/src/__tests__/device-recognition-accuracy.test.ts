import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  assessRecognition,
  computeDeviceHash,
  legacyDeviceHashes,
  normaliseUserAgent,
  rememberDevice,
} = await import("../deviceFingerprint");

const { resolveReactivationSubject } = await import("../localAuth");

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const deviceAuth = codeOnly(read("device-auth.ts"));
const localAuth = codeOnly(read("localAuth.ts"));

const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36";
const ANDROID_CHROME_DESKTOP_MODE =
  "Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.230 Safari/537.36";

describe("the device hash ignores things the customer did not change", () => {
  it("is unaffected by Accept-Language", () => {
    const base = { deviceId: "dev-1", userAgent: ANDROID_CHROME };
    expect(computeDeviceHash({ ...base, acceptLanguage: "en-NG,en;q=0.9" })).toBe(
      computeDeviceHash({ ...base, acceptLanguage: "fr-FR,fr;q=0.9" }),
    );
  });

  it("is unaffected by Accept-Language being absent entirely", () => {
    const base = { deviceId: "dev-1", userAgent: ANDROID_CHROME };
    expect(computeDeviceHash({ ...base, acceptLanguage: "en-NG" })).toBe(
      computeDeviceHash({ ...base, acceptLanguage: undefined }),
    );
  });

  it("is unaffected by 'Request desktop site' on the same handset", () => {
    expect(computeDeviceHash({ deviceId: "dev-1", userAgent: ANDROID_CHROME })).toBe(
      computeDeviceHash({ deviceId: "dev-1", userAgent: ANDROID_CHROME_DESKTOP_MODE }),
    );
  });

  it("is unaffected by a browser auto-update, which the earlier fix established", () => {
    const updated = ANDROID_CHROME.replace("120.0.6099.230", "131.0.6778.81");
    expect(computeDeviceHash({ deviceId: "dev-1", userAgent: ANDROID_CHROME })).toBe(
      computeDeviceHash({ deviceId: "dev-1", userAgent: updated }),
    );
  });

  it("no longer emits a device class term at all", () => {
    expect(normaliseUserAgent(ANDROID_CHROME)).toBe("chrome|android");
    expect(normaliseUserAgent(ANDROID_CHROME).split("|")).toHaveLength(2);
  });
});

describe("the hash still distinguishes a genuinely different device", () => {
  it("changes when the device id is replayed from a different browser", () => {
    const firefox = ANDROID_CHROME.replace("Chrome/120.0.6099.230 Mobile", "Firefox/130.0 Mobile");
    expect(computeDeviceHash({ deviceId: "dev-1", userAgent: ANDROID_CHROME })).not.toBe(
      computeDeviceHash({ deviceId: "dev-1", userAgent: firefox }),
    );
  });

  it("changes when the OS differs — a phone id replayed from a laptop", () => {
    const desktop =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    expect(computeDeviceHash({ deviceId: "dev-1", userAgent: ANDROID_CHROME })).not.toBe(
      computeDeviceHash({ deviceId: "dev-1", userAgent: desktop }),
    );
  });

  it("changes when the device id changes", () => {
    expect(computeDeviceHash({ deviceId: "dev-1", userAgent: ANDROID_CHROME })).not.toBe(
      computeDeviceHash({ deviceId: "dev-2", userAgent: ANDROID_CHROME }),
    );
  });
});

describe("devices trusted under the old formula stay trusted", () => {
  const signals = {
    deviceId: "dev-1",
    userAgent: ANDROID_CHROME,
    acceptLanguage: "en-NG,en;q=0.9",
  };

  it("produces a legacy hash that differs from the current one", () => {
    const legacy = legacyDeviceHashes(signals);
    expect(legacy).toHaveLength(1);
    expect(legacy[0]).not.toBe(computeDeviceHash(signals));
  });

  it("recognises a device stored under the previous formula", () => {
    const storedBeforeTheChange = rememberDevice(null, legacyDeviceHashes(signals)[0]!);

    const result = assessRecognition({
      deviceHash: computeDeviceHash(signals),
      legacyHashes: legacyDeviceHashes(signals),
      ipPrefix: "102.89.44.0/24",
      knownDeviceHashes: storedBeforeTheChange,
      lastDeviceHash: null,
      lastLoginIpPrefix: "102.89.44.0/24",
      firstLogin: false,
    });

    expect(result.newDevice).toBe(false);
    expect(result.stepUpRequired).toBe(false);
  });

  it("recognises it from last_device_hash too, not only the list", () => {
    const result = assessRecognition({
      deviceHash: computeDeviceHash(signals),
      legacyHashes: legacyDeviceHashes(signals),
      ipPrefix: null,
      knownDeviceHashes: null,
      lastDeviceHash: legacyDeviceHashes(signals)[0]!,
      lastLoginIpPrefix: null,
      firstLogin: false,
    });
    expect(result.stepUpRequired).toBe(false);
  });

  it("WOULD have challenged every existing customer without the migration", () => {
    const result = assessRecognition({
      deviceHash: computeDeviceHash(signals),
      ipPrefix: null,
      knownDeviceHashes: rememberDevice(null, legacyDeviceHashes(signals)[0]!),
      lastDeviceHash: null,
      lastLoginIpPrefix: null,
      firstLogin: false,
    });
    expect(result.stepUpRequired).toBe(true);
  });

  it("the login path actually passes them to assessRecognition", () => {
    const start = localAuth.indexOf("const recognition = assessRecognition({");
    expect(start).toBeGreaterThan(-1);
    const call = localAuth.slice(start, localAuth.indexOf("});", start));
    expect(call).toContain("legacyHashes: legacyDeviceHashes({");
    expect(call).toContain('acceptLanguage: req.headers["accept-language"]');
  });

  it("still challenges a device that was never known under either formula", () => {
    const stranger = { deviceId: "dev-999", userAgent: ANDROID_CHROME };
    const result = assessRecognition({
      deviceHash: computeDeviceHash(stranger),
      legacyHashes: legacyDeviceHashes(stranger),
      ipPrefix: null,
      knownDeviceHashes: rememberDevice(null, legacyDeviceHashes(signals)[0]!),
      lastDeviceHash: null,
      lastLoginIpPrefix: null,
      firstLogin: false,
    });
    expect(result.stepUpRequired).toBe(true);
    expect(result.newDevice).toBe(true);
  });
});

describe("the CBN ceiling follows the reason the challenge was issued", () => {
  it("completeReactivation takes the decision as a required argument", () => {
    const signature = deviceAuth.slice(
      deviceAuth.indexOf("export async function completeReactivation"),
      deviceAuth.indexOf("): Promise<ReactivationResult>"),
    );
    expect(signature).toContain("cbnCeiling: boolean");
    expect(signature).not.toMatch(/cbnCeiling\?:/);
    expect(signature).not.toMatch(/cbnCeiling: boolean\s*=/);
  });

  it("only writes an expiry when the ceiling applies", () => {
    const start = deviceAuth.indexOf("export async function completeReactivation");
    const body = deviceAuth.slice(start, deviceAuth.indexOf("DELETE FROM sessions", start));
    expect(body).not.toBe("");
    expect(body).toMatch(/const limitUntil\s*=\s*cbnCeiling\s*\n?\s*\?/);
    // No ceiling: whatever cap is already running (e.g. after a phone change) is kept, never cleared.
    expect(body).toContain("reactivation_limit_until = CASE WHEN ${limitUntil}::timestamp IS NULL THEN reactivation_limit_until");
    // A ceiling never shortens an existing, later cap.
    expect(body).toContain("GREATEST(COALESCE(reactivation_limit_until, ${limitUntil}::timestamp), ${limitUntil}::timestamp)");
    expect(body).not.toMatch(/const limitUntil = new Date\(Date\.now\(\)/);
  });

  it("login applies the ceiling for a device change or a cleared binding, not for recognition", () => {
    const start = localAuth.indexOf("const cbnCeilingApplies");
    const decision = localAuth.slice(start, localAuth.indexOf(";", start));
    expect(decision).not.toBe("");
    expect(decision).toContain('accountState === "PENDING_REACTIVATION"');
    expect(decision).toContain("bindingStepUp");
    expect(decision).not.toContain("recognitionStepUp");
  });

  it("carries the decision to the verifier instead of re-deriving it there", () => {
    expect(localAuth).toContain("cbnCeiling: cbnCeilingApplies");
    expect(localAuth).toContain("subject.cbnCeiling");
  });

  it("tells the client, so the notice is not shown when no cap is coming", () => {
    expect(localAuth).toContain("cbnCeiling: cbnCeilingApplies");
    expect(localAuth).toContain('code: "REQUIRES_REACTIVATION"');
  });

  it("the verification email only threatens a cap when one is coming", () => {
    const template = deviceAuth.slice(
      deviceAuth.indexOf("export function deviceVerificationEmailHtml"),
      deviceAuth.indexOf("export async function initiateReactivation"),
    );
    expect(template).toContain("cbnCeiling");
    expect(template).toMatch(/const cbnNotice = cbnCeiling/);
    const afterNotice = template.slice(template.indexOf("const cbnNotice"));
    expect(afterNotice).toMatch(/CBN regulatory notice/i);
    expect(afterNotice).toContain("20,000");
  });
});

describe("resolveReactivationSubject carries the ceiling decision", () => {
  const now = 1_800_000_000_000;
  const fresh = (extra: Record<string, unknown> = {}) => ({
    pendingReactivation: { userId: "u-1", startedAt: now - 1000, ...extra },
  });

  it("passes through a false decision", () => {
    const subject = resolveReactivationSubject(fresh({ cbnCeiling: false }), now);
    expect(subject.userId).toBe("u-1");
    expect((subject as { cbnCeiling: boolean }).cbnCeiling).toBe(false);
  });

  it("passes through a true decision", () => {
    const subject = resolveReactivationSubject(fresh({ cbnCeiling: true }), now);
    expect((subject as { cbnCeiling: boolean }).cbnCeiling).toBe(true);
  });

  it("defaults a marker written before the field existed to true", () => {
    const subject = resolveReactivationSubject(fresh(), now);
    expect((subject as { cbnCeiling: boolean }).cbnCeiling).toBe(true);
  });

  it("still refuses a marker with no user id, regardless of the ceiling field", () => {
    const subject = resolveReactivationSubject(
      { pendingReactivation: { startedAt: now - 1000, cbnCeiling: false } },
      now,
    );
    expect(subject.userId).toBeNull();
  });

  it("still refuses an expired marker", () => {
    const subject = resolveReactivationSubject(
      { pendingReactivation: { userId: "u-1", startedAt: now - 60 * 60 * 1000, cbnCeiling: false } },
      now,
    );
    expect(subject.userId).toBeNull();
  });
});
