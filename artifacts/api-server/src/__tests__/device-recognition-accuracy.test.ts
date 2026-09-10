/**
 * The same phone was treated as a new device, and then fined for it.
 *
 * ## The two defects
 *
 * **1. The hash drifted on its own.** `computeDeviceHash` folded in the primary
 * `Accept-Language` value and a `mobile`/`desktop` device class derived from the
 * User-Agent. Neither is under either client's control:
 *
 *   · `Accept-Language` is synthesised by the platform from the OS locale list. It changes
 *     when the customer edits their language or region, adds a keyboard, or takes an OS
 *     update — and Android's okhttp does not always send the header at all, in which case
 *     the term silently became `""`, which does not match a hash built from `en-NG`.
 *   · The device class flips from a menu. "Request desktop site" removes the `Mobile`
 *     token, so the same handset hashed differently depending on how the last page loaded.
 *
 * Either flip makes `assessRecognition` report an unrecognised device, which sends the
 * customer to "New Device Verification" on the phone they have always used. This is the
 * same class of bug the file's own docblock already describes having fixed once for raw
 * User-Agent version strings; two volatile terms were left behind.
 *
 * **2. The CBN ₦20,000 ceiling was applied to every verification.**
 * `completeReactivation` set `reactivation_limit_until` unconditionally. It took only
 * `(userId, otp, deviceId)`, so it could not tell which of the three checks had fired —
 * and it is called for all of them. A customer who merely re-verified a device they
 * already owned had their account capped at ₦20,000 for 24 hours.
 *
 * `deviceFingerprint.ts` opens by stating the rule that was being broken: "A customer
 * signing in from a second browser on the same laptop should meet a verification step, not
 * a spending cap. Keeping the two separate is what stops a routine event being punished
 * with a regulatory penalty." The separation existed in the decision and was discarded at
 * the point of enforcement.
 *
 * Together these produce the report exactly: *"sometimes I will use same phone and I will
 * still get this cbn rule"*. The phone was the same; the hash had drifted; the cap came
 * anyway.
 *
 * ## What these tests pin
 *
 * That the volatile terms are gone, that devices already trusted under the old formula are
 * still recognised (otherwise the fix itself challenges every customer on the platform at
 * once), and that the ceiling now follows the reason the challenge was issued.
 */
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

/**
 * Comments stripped before any source assertion.
 *
 * These files carry long explanatory docblocks that quote the very code being asserted, so
 * a naive `toContain` passes against the explanation of a fix that was reverted.
 */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const deviceAuth = codeOnly(read("device-auth.ts"));
const localAuth = codeOnly(read("localAuth.ts"));

/** A realistic Chrome-on-Android UA, of the kind the hash is built from. */
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36";
/** The same handset after the customer tapped "Request desktop site" — no `Mobile` token. */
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
    // Android's okhttp does not always emit the header. Under the old formula the term
    // became "", producing a different hash from the same device's previous login.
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
    // Two terms, browser|os. A third would mean the class crept back in.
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
    // If these were equal the migration would be pointless and the test below vacuous.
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
    /*
     * The counterfactual, stated as a test because it is the reason legacyDeviceHashes
     * exists. Omitting the legacy hashes is what a naive version of this change looks
     * like, and it challenges the entire platform on deploy day — fixing a
     * spurious-challenge bug by issuing a spurious challenge to everybody.
     */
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
    /*
     * Caught by mutation testing: every assertion above passes with `legacyHashes` deleted
     * from the login call site, because they all exercise `assessRecognition` directly. The
     * migration is a property of the WIRING, and the function being capable of honouring a
     * legacy hash is worth nothing if nothing hands it one.
     *
     * Asserted against source because reaching the real call site needs a database, an
     * Express request and a password check. The slice is bounded to the recognition call so
     * a mention of `legacyDeviceHashes` in the reactivate handler cannot satisfy it.
     */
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
    // Not optional and not defaulted: a default is what the old signature effectively had.
    expect(signature).not.toMatch(/cbnCeiling\?:/);
    expect(signature).not.toMatch(/cbnCeiling: boolean\s*=/);
  });

  it("only writes an expiry when the ceiling applies", () => {
    const start = deviceAuth.indexOf("export async function completeReactivation");
    const body = deviceAuth.slice(start, deviceAuth.indexOf("DELETE FROM sessions", start));
    expect(body).not.toBe("");
    expect(body).toMatch(/const limitUntil\s*=\s*cbnCeiling\s*\n?\s*\?/);
    expect(body).toContain("reactivation_limit_until = ${limitUntil}");
    // The unconditional form must not come back.
    expect(body).not.toMatch(/const limitUntil = new Date\(Date\.now\(\)/);
  });

  it("login applies the ceiling for a device change or a cleared binding, not for recognition", () => {
    // Just the assignment statement. A fixed-width window runs into the `if` on the next
    // line, which legitimately mentions recognitionStepUp — the step-up still happens, it
    // just does not carry the cap.
    const start = localAuth.indexOf("const cbnCeilingApplies");
    const decision = localAuth.slice(start, localAuth.indexOf(";", start));
    expect(decision).not.toBe("");
    expect(decision).toContain('accountState === "PENDING_REACTIVATION"');
    expect(decision).toContain("bindingStepUp");
    // The whole point: a bare recognition step-up must not trigger the cap.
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
    /*
     * The notice text must live inside the conditional, not in the always-rendered body — telling
     * somebody their account is about to be limited when it is not is the same error as not telling
     * them when it is.
     *
     * Matched case-INSENSITIVELY on the wording, and on the ₦20,000 figure that is the substance of
     * the notice. The email was rebuilt on the shared design system and the panel's title moved to
     * sentence case ("CBN regulatory notice") along with every other heading in the layer, which broke
     * an exact-case match on a claim that was never about capitalisation. The figure is the part a
     * customer needs and the part that must not drift.
     */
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
    /*
     * Only reachable for challenges already in flight when the new build ships. Those were
     * issued by code that would have applied the ceiling, so honouring it keeps the CBN
     * control intact across the rollout. Defaulting to false would waive a regulatory limit
     * for a deploy window because of a missing key.
     */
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
