/**
 * Device recognition, and the idle step-up on money-out.
 *
 * ## Device recognition
 *
 * The existing CBN binding (device-auth.ts) enforces one permitted device, and changing
 * it costs an OTP plus a ₦20,000 cap for 24 hours. Recognition answers a different and
 * softer question — "have we seen this device and this network before" — because a
 * customer opening a second browser deserves a verification step, not a spending cap.
 *
 * The hash exists because the client's own device id is a value the client chooses:
 * anyone replaying a captured login can send the same string. Mixing in headers the
 * client does not think to forge raises the cost of a replay from nothing to
 * "reproduce the victim's headers". It is not proof of a device — nothing available to
 * a web server is — and the tests below are written to that claim, not a stronger one.
 *
 * ## Idle step-up
 *
 * Five minutes of inactivity means the next payment needs the PIN again. Deliberately
 * NOT the session lifetime: destroying a session after five minutes would sign
 * customers out mid-task, and the honest consequence of that is people leaving the app
 * open and typing their password into whatever prompts them. Browsing stays available;
 * anything irreversible re-authorises.
 */
import { describe, it, expect, vi } from "vitest";

/*
 * security.ts reaches rateLimitStore.ts, which reaches db.ts, which refuses to load
 * without a connection string. Set it before the dynamic imports below — static
 * imports are hoisted above this assignment and would fail.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  assessRecognition,
  computeDeviceHash,
  ipPrefix,
  legacyDeviceHashes,
  parseKnownDevices,
  rememberDevice,
  MAX_KNOWN_DEVICES,
} = await import("../deviceFingerprint");
const { STEP_UP_IDLE_MS, requireRecentActivity } = await import("../security");

describe("the device hash", () => {
  const base = {
    deviceId: "device-uuid-1",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)",
    acceptLanguage: "en-NG,en;q=0.9",
  };

  it("is stable for the same signals", () => {
    expect(computeDeviceHash(base)).toBe(computeDeviceHash({ ...base }));
  });

  it("changes when the client id changes", () => {
    expect(computeDeviceHash({ ...base, deviceId: "other" })).not.toBe(computeDeviceHash(base));
  });

  it("changes when the user agent changes to a different browser, so a replayed id alone is not enough", () => {
    /*
     * The point of the whole exercise: a stolen device id presented from a different
     * browser produces a different hash and meets the step-up.
     */
    expect(computeDeviceHash({ ...base, userAgent: "curl/8.4.0" })).not.toBe(computeDeviceHash(base));
  });

  it("does NOT change when only the browser's version number changes", () => {
    /*
     * The bug this exists to prevent, reported as: log out, log back in on the SAME
     * phone days later, and be asked for a new-device code anyway. Chrome on Android
     * auto-updates in the background on its own schedule — the customer does nothing
     * to cause this — and the version number is embedded in the raw UA string.
     *
     * `computeDeviceHash` used to fold in the raw header, so a version bump alone
     * produced a different hash: the same physical phone looked unrecognised purely
     * because its browser updated itself. This is the regression guard.
     */
    const olderChrome = { ...base, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/118.0.5993.111 Mobile Safari/537.36" };
    const newerChrome = { ...base, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/124.0.6367.207 Mobile Safari/537.36" };
    expect(computeDeviceHash(olderChrome)).toBe(computeDeviceHash(newerChrome));
  });

  it("does NOT change when the underlying OS ships a point release", () => {
    // iOS 17.0 → 17.4 is the same install, same device, same browser choice.
    const iosOld = { ...base, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" };
    const iosNew = { ...base, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)" };
    expect(computeDeviceHash(iosOld)).toBe(computeDeviceHash(iosNew));
  });

  it("STILL changes for a genuinely different browser on the same OS", () => {
    // Switching from Chrome to Firefox on the same Android handset is a different
    // browser profile and must still be caught — normalising away the version must
    // not normalise away the identity of the browser itself.
    const chrome = { ...base, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/124.0.0.0 Mobile Safari/537.36" };
    const firefox = { ...base, userAgent: "Mozilla/5.0 (Android 13; Mobile) Firefox/125.0" };
    expect(computeDeviceHash(chrome)).not.toBe(computeDeviceHash(firefox));
  });

  it("STILL changes for a genuinely different OS", () => {
    const android = { ...base, userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/124.0.0.0 Mobile Safari/537.36" };
    const ios = { ...base, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) CriOS/124.0.0.0 Mobile Safari/537.36" };
    expect(computeDeviceHash(android)).not.toBe(computeDeviceHash(ios));
  });

  it("does not mistake Edge or Samsung Internet for Chrome, though both carry a chrome/safari token", () => {
    // Both vendors include "Chrome" and "Safari" tokens in their UA for site
    // compatibility. Matching on the first token found would misclassify them.
    const edge = { ...base, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0" };
    const chrome = { ...base, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36" };
    expect(computeDeviceHash(edge)).not.toBe(computeDeviceHash(chrome));
  });

  it("ignores header casing and whitespace, which vary without the device changing", () => {
    expect(
      computeDeviceHash({ ...base, userAgent: "  MOZILLA/5.0 (IPHONE; CPU IPHONE OS 17_0)  " }),
    ).toBe(computeDeviceHash(base));
  });

  it("ignores the tail of accept-language, which varies with locale settings", () => {
    // Only the primary language is significant; the q-weighted tail changes for
    // reasons that have nothing to do with the device.
    expect(computeDeviceHash({ ...base, acceptLanguage: "en-NG,fr;q=0.4,de;q=0.1" })).toBe(
      computeDeviceHash(base),
    );
  });

  it("still produces a hash when the client sends no id", () => {
    // An older client that omits deviceId must not crash the login path; it simply
    // gets a hash derived from its headers.
    const hash = computeDeviceHash({ deviceId: null, userAgent: "UA", acceptLanguage: "en" });
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is 128 bits of hex — long enough not to collide, short enough to read in a log", () => {
    expect(computeDeviceHash(base)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("never contains the raw signals", () => {
    const hash = computeDeviceHash(base);
    expect(hash).not.toContain("device-uuid-1");
    expect(hash).not.toContain("iPhone");
  });
});

describe("the IP prefix", () => {
  it("reduces IPv4 to its /24", () => {
    expect(ipPrefix("102.89.34.17")).toBe("102.89.34.0/24");
  });

  it("treats two addresses in the same /24 as the same network", () => {
    // Nigerian mobile data reassigns addresses constantly. Comparing full addresses
    // would flag nearly every login, and a step-up that always fires is one people
    // learn to click through without reading.
    expect(ipPrefix("102.89.34.17")).toBe(ipPrefix("102.89.34.200"));
  });

  it("distinguishes different networks", () => {
    expect(ipPrefix("102.89.34.17")).not.toBe(ipPrefix("41.58.100.17"));
  });

  it("reduces IPv6 to its /48", () => {
    expect(ipPrefix("2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toBe("2001:0db8:85a3::/48");
  });

  it("unwraps an IPv4-mapped IPv6 address", () => {
    // ::ffff:1.2.3.4 is an IPv4 address wearing a hat; treating it as IPv6 would make
    // the same device look like it had changed network.
    expect(ipPrefix("::ffff:102.89.34.17")).toBe("102.89.34.0/24");
  });

  it("returns null for anything it cannot parse, rather than guessing", () => {
    expect(ipPrefix(null)).toBeNull();
    expect(ipPrefix(undefined)).toBeNull();
    expect(ipPrefix("")).toBeNull();
    expect(ipPrefix("   ")).toBeNull();
    expect(ipPrefix("not-an-ip")).toBeNull();
    expect(ipPrefix("999.1.1.1")).toBeNull();
  });
});

describe("the known-device set", () => {
  it("remembers a hash", () => {
    const stored = rememberDevice(null, "aaa");
    expect(parseKnownDevices(stored)).toEqual(["aaa"]);
  });

  it("puts the most recent first and does not duplicate", () => {
    let stored = rememberDevice(null, "aaa");
    stored = rememberDevice(stored, "bbb");
    stored = rememberDevice(stored, "aaa");
    expect(parseKnownDevices(stored)).toEqual(["aaa", "bbb"]);
  });

  it("is bounded, so the column cannot grow without limit", () => {
    let stored: string | null = null;
    for (let i = 0; i < 40; i += 1) stored = rememberDevice(stored, `hash-${i}`);
    expect(parseKnownDevices(stored).length).toBe(MAX_KNOWN_DEVICES);
    // The newest survives; the oldest is dropped.
    expect(parseKnownDevices(stored)[0]).toBe("hash-39");
  });

  /**
   * The cap is asserted against the constant above, so this pins the constant.
   *
   * Without it, "bounded" would be satisfied by any value at all, including one large
   * enough that the column grows without practical limit — which is the thing the previous
   * test claims to prevent.
   *
   * The lower bound matters just as much and is the reason the value was raised from five.
   * One ordinary customer runs the mobile app, the mobile browser, a laptop browser and a
   * second laptop browser; five leaves room for one more before the least-recently-used
   * entry is silently evicted, and the evicted device is usually one they still own. They
   * then meet "New Device Verification" on a phone they have used for months.
   */
  it("remembers enough devices for a real household, without being unbounded", () => {
    expect(MAX_KNOWN_DEVICES).toBeGreaterThanOrEqual(8);
    expect(MAX_KNOWN_DEVICES).toBeLessThanOrEqual(25);
  });

  it("treats a malformed column as no known devices", () => {
    // Failing towards asking for a step-up rather than towards skipping one.
    expect(parseKnownDevices("{not json")).toEqual([]);
    expect(parseKnownDevices('"a string"')).toEqual([]);
    expect(parseKnownDevices("[1, 2, 3]")).toEqual([]);
  });
});

describe("when a step-up is required", () => {
  const KNOWN = "known-hash";
  const NETWORK = "102.89.34.0/24";

  function input(overrides: Record<string, unknown> = {}) {
    return {
      deviceHash: KNOWN,
      ipPrefix: NETWORK,
      knownDeviceHashes: JSON.stringify([KNOWN]),
      lastDeviceHash: KNOWN,
      lastLoginIpPrefix: NETWORK,
      firstLogin: false,
      ...overrides,
    } as Parameters<typeof assessRecognition>[0];
  }

  it("never on the first recorded login", () => {
    /*
     * There is nothing to compare against, and demanding a code from a customer whose
     * very first action is to sign in would block onboarding for no security gain —
     * that login IS the baseline.
     */
    const result = assessRecognition(input({ firstLogin: true }));
    expect(result.stepUpRequired).toBe(false);
    expect(result.reason).toMatch(/first recorded login/);
  });

  it("not for a recognised device on a recognised network", () => {
    expect(assessRecognition(input()).stepUpRequired).toBe(false);
  });

  it("always for an unrecognised device", () => {
    const result = assessRecognition(input({ deviceHash: "new-hash", lastDeviceHash: KNOWN }));
    expect(result.stepUpRequired).toBe(true);
    expect(result.newDevice).toBe(true);
  });

  it("NOT for a known device on a new network", () => {
    /*
     * Address churn is normal. Escalating on it alone would fire constantly, and the
     * pairing of an unknown device WITH an unknown network is the combination that
     * actually distinguishes a stolen credential from a carrier reassignment.
     */
    const result = assessRecognition(input({ ipPrefix: "41.58.100.0/24" }));
    expect(result.stepUpRequired).toBe(false);
    expect(result.newNetwork).toBe(true);
    expect(result.reason).toMatch(/new network/);
  });

  it("reports both signals when an unknown device arrives on an unknown network", () => {
    const result = assessRecognition(
      input({ deviceHash: "new-hash", ipPrefix: "41.58.100.0/24" }),
    );
    expect(result.stepUpRequired).toBe(true);
    expect(result.reason).toMatch(/unrecognised device on an unrecognised network/);
  });

  it("accepts a device from the known set even when it is not the most recent", () => {
    // A customer alternating between a phone and a laptop must not meet a step-up on
    // every switch.
    const result = assessRecognition(
      input({ deviceHash: "laptop", knownDeviceHashes: JSON.stringify(["phone", "laptop"]), lastDeviceHash: "phone" }),
    );
    expect(result.stepUpRequired).toBe(false);
  });

  it("does not flag a new network when we have no previous network recorded", () => {
    // Our own observability gap is not evidence about the customer.
    const result = assessRecognition(input({ lastLoginIpPrefix: null }));
    expect(result.newNetwork).toBe(false);
    expect(result.stepUpRequired).toBe(false);
  });

  it("does not flag a new network when the current IP is unparseable", () => {
    const result = assessRecognition(input({ ipPrefix: null }));
    expect(result.newNetwork).toBe(false);
  });
});

describe("the idle step-up on money-out", () => {
  const FIVE_MINUTES = 5 * 60 * 1000;

  function run(session: Record<string, unknown> | null) {
    const req: any = { session };
    const body: any = {};
    let status = 0;
    const res: any = {
      status(code: number) {
        status = code;
        return res;
      },
      json(payload: any) {
        Object.assign(body, payload);
        return res;
      },
    };
    const next = vi.fn();
    requireRecentActivity(req, res, next);
    return { status, body, next, req };
  }

  it("is set to five minutes", () => {
    expect(STEP_UP_IDLE_MS).toBe(FIVE_MINUTES);
  });

  it("lets an unauthenticated request through — it is somebody else's problem", () => {
    expect(run(null).next).toHaveBeenCalled();
    expect(run({}).next).toHaveBeenCalled();
  });

  it("lets a freshly created session through", () => {
    // No previous activity means the login that made this session IS the
    // authentication, so it is as fresh as it gets.
    const { next } = run({ userId: "u1" });
    expect(next).toHaveBeenCalled();
  });

  it("lets an active session through", () => {
    const { next } = run({ userId: "u1", previousActivityAt: Date.now() - 30_000 });
    expect(next).toHaveBeenCalled();
  });

  it("refuses a payment on a session idle beyond the window", () => {
    const { status, body, next } = run({
      userId: "u1",
      previousActivityAt: Date.now() - (FIVE_MINUTES + 60_000),
    });
    expect(next).not.toHaveBeenCalled();
    expect(status).toBe(401);
    expect(body.code).toBe("STEP_UP_REQUIRED");
    expect(body.message).toMatch(/confirm your PIN/i);
    expect(body.idleSeconds).toBeGreaterThan(300);
  });

  it("accepts a recently verified PIN as the step-up, so the retry succeeds", () => {
    /*
     * Without this the customer would be told to enter their PIN, enter it, and be
     * refused again by the same check — an unresolvable loop. requirePinForDebit
     * stamps stepUpVerifiedAt for exactly this reason.
     */
    const { next } = run({
      userId: "u1",
      previousActivityAt: Date.now() - (FIVE_MINUTES + 60_000),
      stepUpVerifiedAt: Date.now() - 1_000,
    });
    expect(next).toHaveBeenCalled();
  });

  it("does not accept a stale step-up verification", () => {
    const { status, body } = run({
      userId: "u1",
      previousActivityAt: Date.now() - (FIVE_MINUTES + 60_000),
      stepUpVerifiedAt: Date.now() - (FIVE_MINUTES + 60_000),
    });
    expect(status).toBe(401);
    expect(body.code).toBe("STEP_UP_REQUIRED");
  });

  it("does NOT destroy the session — the customer stays signed in", () => {
    const destroy = vi.fn();
    const req: any = {
      session: { userId: "u1", previousActivityAt: Date.now() - (FIVE_MINUTES + 60_000), destroy },
    };
    const res: any = { status: () => res, json: () => res };
    requireRecentActivity(req, res, vi.fn());
    // Signing someone out mid-task is what this design deliberately avoids.
    expect(destroy).not.toHaveBeenCalled();
  });
});

describe("how the pieces are wired together", () => {
  const source = (() => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    return {
      login: readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8"),
      routes: readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8"),
      pinGate: readFileSync(join(import.meta.dirname, "..", "pinGate.ts"), "utf8"),
      security: readFileSync(join(import.meta.dirname, "..", "security.ts"), "utf8"),
    };
  })();

  it("routes a recognition step-up into the existing OTP flow rather than a second mechanism", () => {
    // Building a parallel verification path is how two divergent ones end up in a
    // codebase; both signals funnel into initiateReactivation.
    expect(source.login).toContain("|| recognitionStepUp");
    expect(source.login).toContain("initiateReactivation");
  });

  it("exempts admins from recognition, who already carry their own second factor", () => {
    expect(source.login).toContain("recognition.stepUpRequired && !user.isAdmin");
  });

  it("records the device only after a login that succeeded", () => {
    // Recording on failure would teach the account to trust the attacker's device.
    const successBlock = source.login.slice(source.login.indexOf("bindDeviceAndKillOtherSessions"));
    expect(successBlock).toContain("lastDeviceHash: deviceHash");
    expect(successBlock).toContain("rememberDevice(");
  });

  it("trusts the device after a passed OTP step-up", () => {
    // A verification step that repeats after being satisfied trains people to approve
    // it without thinking.
    const reactivate = source.login.slice(source.login.indexOf('app.post("/api/auth/reactivate"'));
    expect(reactivate).toContain("rememberDevice(");
    expect(reactivate).toContain("trusted after successful OTP step-up");
  });

  it("mounts the idle check on every money-out route", () => {
    for (const marker of [
      'app.post("/api/transfers/internal"',
      'app.post("/api/transfers/external"',
      "app.post(api.transactions.airtime.path",
      "app.post(api.transactions.data.path",
      "app.post(api.transactions.electricity.path",
      "app.post(api.transactions.cable.path",
    ]) {
      const line = source.routes.split("\n").find((l) => l.includes(marker));
      expect(line, `${marker} should carry requireRecentActivity`).toContain("requireRecentActivity");
    }
  });

  it("stamps the step-up on a successful PIN verification", () => {
    expect(source.pinGate).toContain("req.session.stepUpVerifiedAt = Date.now()");
    // Both inline transfer gates do it too, since they call checkPinForDebit directly.
    const stamps = source.routes.match(/req\.session\.stepUpVerifiedAt = Date\.now\(\)/g) ?? [];
    expect(stamps.length).toBeGreaterThanOrEqual(2);
  });

  it("preserves the previous activity timestamp before overwriting it", () => {
    /*
     * inactivityCheck stamps lastUserActivity on every request. If requireRecentActivity
     * read that, it would always see a zero-length gap and pass for ever.
     */
    expect(source.security).toContain("sess.previousActivityAt = last ?? now");
  });
});
