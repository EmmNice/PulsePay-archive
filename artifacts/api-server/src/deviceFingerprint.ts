/**
 * Device and network recognition for sign-in.
 *
 * ## How this differs from the existing device binding
 *
 * `device-auth.ts` implements the CBN one-account-one-device rule: exactly one
 * permitted device, and changing it costs an emailed OTP plus a ₦20,000 ceiling for
 * 24 hours. That is a regulatory control about which device may operate the account.
 *
 * This module answers a different question — "have we seen this device and this
 * network before" — and is deliberately weaker in consequence. A customer signing in
 * from a second browser on the same laptop should meet a verification step, not a
 * spending cap. Keeping the two separate is what stops a routine event being
 * punished with a regulatory penalty.
 *
 * ## Why the client's device id alone is not a fingerprint
 *
 * The web app generates a UUID and keeps it in localStorage; the mobile app does the
 * same in SecureStore. That identifies a browser profile, and it is useful, but it is
 * a value the client chooses — anyone replaying a captured login can send the same
 * string. So the hash combines it with a header the client does not think to forge and
 * cannot trivially match: the user agent, reduced to its browser and OS family. A
 * stolen device id replayed from a different browser produces a different hash and
 * meets the step-up.
 *
 * It is still not proof of a device. Nothing available to a web server is. It raises
 * the cost of a replay from zero to "reproduce the victim's headers", and it is one
 * signal among several rather than an authorisation decision on its own.
 *
 * ## Why Accept-Language is NOT in the hash
 *
 * It used to be, and it was the largest remaining source of the false "new device" this
 * module's own docblock complains about below.
 *
 * Accept-Language is not something either PulsePay client sets. It is synthesised by
 * the platform from the operating system's locale list — okhttp on Android, CFNetwork
 * on iOS — so it changes when the customer edits their language or region settings,
 * when they add a keyboard, and when an OS update reorders the list. Android's okhttp
 * does not always send the header at all, in which case the term silently became the
 * empty string, and a hash computed with `""` does not match one computed with `en-NG`.
 * A term that flips based on whether a header happened to be emitted is not identity.
 *
 * The security it bought was close to zero. Anyone replaying a stolen device id from a
 * different machine is already having to match browser family and OS family; matching
 * a locale as well is not an extra obstacle, because for a Nigerian customer base the
 * value is very nearly a constant. Removing it costs almost no entropy and removes a
 * whole class of unprompted verification.
 *
 * The field remains on `DeviceSignals` because `legacyDeviceHashes` needs it to
 * reproduce hashes already stored against live accounts. Nothing else reads it.
 *
 * The user-agent contribution is the browser/OS/device-class FAMILY
 * (`normaliseUserAgent`, below), not the raw header. The raw header carries the
 * browser's own version number, and Chrome/Safari update themselves in the
 * background on their own schedule — so hashing the raw string made the same
 * physical phone look unrecognised purely because its browser had updated between
 * two logins, with the customer having done nothing to cause it. That was a real,
 * reported bug: a customer signing back into the SAME device shortly after
 * signing out kept landing on the new-device step-up.
 *
 * ## Why IP is compared by prefix
 *
 * Nigerian mobile data reassigns addresses constantly; a customer's IP can change
 * between two requests in the same session. Comparing full addresses would flag
 * almost every login, and a step-up that fires every time is one people learn to
 * click through without reading — which is worse than not having it. So the
 * comparison is on the /24 for IPv4 and the /48 for IPv6: enough to notice a
 * different network or country, coarse enough to ignore ordinary churn.
 */
import crypto from "node:crypto";

/**
 * How many recent device hashes to remember per account.
 *
 * Raised from 5. Five sounds generous until it is counted against one ordinary
 * customer: the mobile app, the mobile browser, a laptop browser, a second laptop
 * browser, and a work machine is already five, and the sixth login evicts the first.
 * Because eviction is silent and the evicted entry is usually the device they use
 * least often rather than one they have stopped using, the customer meets a
 * verification step on a device they have used for months. Ten costs a few hundred
 * bytes in a text column and removes the churn entirely for a realistic household.
 *
 * Exported so the test that guards boundedness can assert against this value instead of
 * repeating the number — a literal in the test means raising the cap looks like a
 * regression, which is how a test stops describing an invariant and starts pinning a
 * constant. The test additionally bounds the constant itself, so it cannot be quietly set
 * high enough to make the list unbounded in practice.
 */
export const MAX_KNOWN_DEVICES = 10;

/**
 * Reduce a User-Agent string to browser family + OS family + device class,
 * with every version number stripped.
 *
 * ## The bug this fixes
 *
 * The hash used to fold in the RAW User-Agent header, verbatim. That string
 * contains the browser's own version — `Chrome/120.0.6099.230` — and Chrome on
 * Android auto-updates in the background on its own schedule, typically every few
 * weeks, with no action from the customer and no way for them to know it happened.
 * Safari and Samsung Internet do the same.
 *
 * So a customer signing back into the SAME phone, days apart, could get a
 * different raw UA purely because the browser updated itself in between — and the
 * hash changed, and the server genuinely could not tell that apart from a login on
 * a different device. The customer's report was exactly this: log out, log back
 * in later on the same handset, and land back on "New Device Verification" for no
 * reason they did anything to cause.
 *
 * It is not a hypothetical: this file's own test suite asserted a UA change
 * produces a different hash, intending to prove a REPLAYED device id from a
 * different browser gets caught — true, but the same mechanism also caught a
 * browser that updated itself.
 *
 * ## What is kept, and why it is still a real signal
 *
 * Browser family (Chrome / Safari / Firefox / Edge / Samsung Internet / …), OS
 * family (Android / iOS / Windows / macOS / …), and whether the UA advertises
 * itself as Mobile. None of those change when a browser auto-updates. All three
 * DO change when the login genuinely comes from a different device or a different
 * browser on the same device — switching from Chrome to Firefox, or from a phone
 * to a laptop, is still caught, which is the property this exists to keep.
 *
 * Order-independent extraction (regex over the whole string, not positional
 * parsing) because UA string field order is not something any of these vendors
 * treat as a stable contract.
 */
export function normaliseUserAgent(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "";

  const browser = (() => {
    // Checked in an order that resolves the UA strings that legitimately claim
    // several tokens at once — Edge and Samsung Internet both include "Chrome" and
    // "Safari" in their own UA for compatibility, so the vendor-specific tokens are
    // tested first.
    if (/edg\//i.test(ua)) return "edge";
    if (/samsungbrowser\//i.test(ua)) return "samsung-internet";
    if (/opr\/|opera/i.test(ua)) return "opera";
    if (/firefox\//i.test(ua)) return "firefox";
    if (/crios\//i.test(ua)) return "chrome-ios";
    if (/fxios\//i.test(ua)) return "firefox-ios";
    if (/chrome\//i.test(ua)) return "chrome";
    // Safari's token is present in Chrome's UA too, so it is checked last —
    // reaching here means none of the above matched.
    if (/safari\//i.test(ua)) return "safari";
    return "other";
  })();

  const os = (() => {
    if (/android/i.test(ua)) return "android";
    if (/iphone|ipad|ipod|cpu os/i.test(ua)) return "ios";
    if (/windows/i.test(ua)) return "windows";
    if (/mac os x|macintosh/i.test(ua)) return "macos";
    if (/linux/i.test(ua)) return "linux";
    return "other";
  })();

  return `${browser}|${os}`;
}

/**
 * The previous form of `normaliseUserAgent`, which also folded in a device class.
 *
 * Retained ONLY so `legacyDeviceHashes` can reproduce hashes already stored against
 * live accounts. Nothing else should call it.
 *
 * ## Why the device class was dropped
 *
 * `/mobile/i.test(ua) ? "mobile" : "desktop"` reads like a property of the hardware.
 * It is not — it is a property of the string the browser chose to send on that
 * request, and the customer can flip it from a menu. "Request desktop site" in Chrome
 * or Safari removes the `Mobile` token, so the same handset hashes differently
 * depending on how the last page was loaded. iPadOS sends a desktop UA by default and
 * a mobile one in some embedded views. Chrome's ongoing User-Agent Reduction is
 * progressively freezing and removing these tokens outright.
 *
 * It also earned nothing. The term only ever took two values, so it added at most one
 * bit against an attacker replaying a stolen device id — and any such attacker is
 * already sending a full UA that has to match on browser family and OS family. One bit
 * of entropy is not worth a false "new device" every time somebody taps a menu item.
 */
function legacyUserAgentWithDeviceClass(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "";
  const deviceClass = /mobile/i.test(ua) ? "mobile" : "desktop";
  return `${normaliseUserAgent(userAgent)}|${deviceClass}`;
}

export interface DeviceSignals {
  /** The client-supplied id (localStorage UUID / SecureStore value). May be absent. */
  deviceId?: string | null;
  userAgent?: string | null;
  acceptLanguage?: string | null;
  ip?: string | null;
}

/**
 * Stable hash of the signals that identify a device.
 *
 * Truncated to 32 hex characters: 128 bits, which is far beyond what a collision
 * would need, and short enough to read in a log line.
 */
function hashTerms(terms: readonly string[]): string {
  return crypto.createHash("sha256").update(terms.join("|")).digest("hex").slice(0, 32);
}

export function computeDeviceHash(signals: DeviceSignals): string {
  return hashTerms([
    signals.deviceId ?? "",
    // Browser family + OS family — see normaliseUserAgent's docblock. NOT the raw
    // header: the raw header carries the browser's own version number, which changes
    // on a silent auto-update with no action from the customer, and previously made
    // the same physical device look unrecognised days or weeks apart.
    normaliseUserAgent(signals.userAgent),
  ]);
}

/**
 * Hashes this same device would have produced under a PREVIOUS version of the formula.
 *
 * ## Why this exists
 *
 * Changing what goes into the hash silently invalidates every hash already stored in
 * `users.known_device_hashes`. Without this, the deploy that fixes the false positives
 * would itself cause one: every customer on the platform meets "New Device
 * Verification" on their next sign-in, on the device they have always used, all at
 * once. Fixing a spurious-challenge bug by issuing a spurious challenge to everybody is
 * not a fix.
 *
 * So a stored hash counts as recognised if it matches the current formula OR any
 * previous one. The login success path then re-records the device under the CURRENT
 * hash (`rememberDevice`), so each account migrates itself on first use and the legacy
 * entries age out of the bounded list without anything having to sweep them.
 *
 * These are recognition-only. A legacy hash is never written.
 */
export function legacyDeviceHashes(signals: DeviceSignals): string[] {
  return [
    /*
     * v2 — device id + browser|os|deviceClass + primary Accept-Language.
     *
     * The formula in production before this change. Both dropped terms were sources of
     * the false "new device" the customer reported: see legacyUserAgentWithDeviceClass
     * for the device class, and the Accept-Language note below.
     */
    hashTerms([
      signals.deviceId ?? "",
      legacyUserAgentWithDeviceClass(signals.userAgent),
      (signals.acceptLanguage ?? "").trim().toLowerCase().split(",")[0] ?? "",
    ]),
  ];
}

/**
 * The network prefix an address belongs to.
 *
 * Returns null for an unparseable or absent address, and a null prefix never
 * triggers a step-up — a missing IP is our own observability gap, not evidence
 * about the customer.
 */
export function ipPrefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const trimmed = ip.trim();
  if (!trimmed) return null;

  // IPv4-mapped IPv6 (::ffff:1.2.3.4) is an IPv4 address wearing a hat.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  const candidate = mapped ? mapped[1] : trimmed;

  if (/^\d+\.\d+\.\d+\.\d+$/.test(candidate)) {
    const octets = candidate.split(".");
    if (octets.some((o) => Number(o) > 255)) return null;
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
  }

  if (candidate.includes(":")) {
    // First three hextets ≈ /48, the smallest block normally routed to one site.
    const hextets = candidate.split(":").filter((h) => h !== "");
    if (hextets.length < 3) return null;
    return `${hextets.slice(0, 3).join(":")}::/48`;
  }

  return null;
}

export function parseKnownDevices(stored: string | null | undefined): string[] {
  if (!stored) return [];
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    // A malformed column is treated as "no known devices", which fails towards
    // asking for a step-up rather than towards skipping one.
    return [];
  }
}

/** Add a hash to the known set, most-recent-first, bounded. */
export function rememberDevice(stored: string | null | undefined, hash: string): string {
  const existing = parseKnownDevices(stored).filter((h) => h !== hash);
  return JSON.stringify([hash, ...existing].slice(0, MAX_KNOWN_DEVICES));
}

export interface RecognitionInput {
  deviceHash: string;
  /**
   * Hashes this device would have produced under an earlier version of the formula.
   *
   * A match on one of these counts as recognised — see `legacyDeviceHashes`. Optional so
   * a caller that does not care about migration (tests, tooling) can omit it, but the
   * login path must pass it or every existing customer meets a step-up on deploy.
   */
  legacyHashes?: readonly string[];
  ipPrefix: string | null;
  knownDeviceHashes: string | null;
  lastDeviceHash: string | null;
  lastLoginIpPrefix: string | null;
  /** True when this account has never completed a login we recorded signals for. */
  firstLogin: boolean;
}

export interface RecognitionResult {
  /** True when a step-up should be required before the session is granted. */
  stepUpRequired: boolean;
  newDevice: boolean;
  newNetwork: boolean;
  /** Operator-facing summary for the security event. */
  reason: string | null;
}

/**
 * Decide whether this sign-in needs a step-up.
 *
 * The first login for an account never does. There is nothing to compare against,
 * and demanding a verification step from a customer whose very first action is to
 * sign in would block onboarding for no security gain — that login IS the baseline.
 *
 * A new device always does. A new network on its own does not: address churn is
 * normal, so an unrecognised network is only escalated when it arrives together with
 * an unrecognised device. That pairing is the signal that actually distinguishes a
 * stolen credential being used elsewhere from a customer whose carrier moved them.
 */
export function assessRecognition(input: RecognitionInput): RecognitionResult {
  if (input.firstLogin) {
    return { stepUpRequired: false, newDevice: true, newNetwork: true, reason: "first recorded login" };
  }

  const known = parseKnownDevices(input.knownDeviceHashes);
  /*
   * The current hash first, then any legacy forms. A stored record written before the
   * formula changed still identifies the same physical device, and refusing to accept it
   * would turn a fix for spurious challenges into a platform-wide spurious challenge.
   */
  const candidates = [input.deviceHash, ...(input.legacyHashes ?? [])];
  const seenBefore = candidates.some(
    (hash) => known.includes(hash) || input.lastDeviceHash === hash,
  );
  const newDevice = !seenBefore;

  const newNetwork =
    input.ipPrefix !== null &&
    input.lastLoginIpPrefix !== null &&
    input.ipPrefix !== input.lastLoginIpPrefix;

  if (newDevice) {
    return {
      stepUpRequired: true,
      newDevice,
      newNetwork,
      reason: newNetwork ? "unrecognised device on an unrecognised network" : "unrecognised device",
    };
  }

  return {
    stepUpRequired: false,
    newDevice: false,
    newNetwork,
    reason: newNetwork ? "known device on a new network" : null,
  };
}
