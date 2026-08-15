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
 * string. So the hash combines it with headers the client does not think to forge and
 * cannot trivially match: the user agent and the accept-language. A stolen device id
 * replayed from a different browser produces a different hash and meets the step-up.
 *
 * It is still not proof of a device. Nothing available to a web server is. It raises
 * the cost of a replay from zero to "reproduce the victim's headers", and it is one
 * signal among several rather than an authorisation decision on its own.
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

/** How many recent device hashes to remember per account. */
const MAX_KNOWN_DEVICES = 5;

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
export function computeDeviceHash(signals: DeviceSignals): string {
  const parts = [
    signals.deviceId ?? "",
    // Normalised because header casing and spacing vary between clients without the
    // device having changed.
    (signals.userAgent ?? "").trim().toLowerCase(),
    (signals.acceptLanguage ?? "").trim().toLowerCase().split(",")[0] ?? "",
  ];
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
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
  const seenBefore = known.includes(input.deviceHash) || input.lastDeviceHash === input.deviceHash;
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
