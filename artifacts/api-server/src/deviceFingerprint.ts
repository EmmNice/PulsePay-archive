import crypto from "node:crypto";

export const MAX_KNOWN_DEVICES = 10;

export function normaliseUserAgent(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "";

  const browser = (() => {
    if (/edg\//i.test(ua)) return "edge";
    if (/samsungbrowser\//i.test(ua)) return "samsung-internet";
    if (/opr\/|opera/i.test(ua)) return "opera";
    if (/firefox\//i.test(ua)) return "firefox";
    if (/crios\//i.test(ua)) return "chrome-ios";
    if (/fxios\//i.test(ua)) return "firefox-ios";
    if (/chrome\//i.test(ua)) return "chrome";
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

function legacyUserAgentWithDeviceClass(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "";
  const deviceClass = /mobile/i.test(ua) ? "mobile" : "desktop";
  return `${normaliseUserAgent(userAgent)}|${deviceClass}`;
}

export interface DeviceSignals {
  deviceId?: string | null;
  userAgent?: string | null;
  acceptLanguage?: string | null;
  ip?: string | null;
}

function hashTerms(terms: readonly string[]): string {
  return crypto.createHash("sha256").update(terms.join("|")).digest("hex").slice(0, 32);
}

export function computeDeviceHash(signals: DeviceSignals): string {
  return hashTerms([
    signals.deviceId ?? "",
    normaliseUserAgent(signals.userAgent),
  ]);
}

export function legacyDeviceHashes(signals: DeviceSignals): string[] {
  return [
    hashTerms([
      signals.deviceId ?? "",
      legacyUserAgentWithDeviceClass(signals.userAgent),
      (signals.acceptLanguage ?? "").trim().toLowerCase().split(",")[0] ?? "",
    ]),
  ];
}

export function ipPrefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const trimmed = ip.trim();
  if (!trimmed) return null;

  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  const candidate = mapped ? mapped[1] : trimmed;

  if (/^\d+\.\d+\.\d+\.\d+$/.test(candidate)) {
    const octets = candidate.split(".");
    if (octets.some((o) => Number(o) > 255)) return null;
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
  }

  if (candidate.includes(":")) {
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
    return [];
  }
}

export function rememberDevice(stored: string | null | undefined, hash: string): string {
  const existing = parseKnownDevices(stored).filter((h) => h !== hash);
  return JSON.stringify([hash, ...existing].slice(0, MAX_KNOWN_DEVICES));
}

export interface RecognitionInput {
  deviceHash: string;
  legacyHashes?: readonly string[];
  ipPrefix: string | null;
  knownDeviceHashes: string | null;
  lastDeviceHash: string | null;
  lastLoginIpPrefix: string | null;
  firstLogin: boolean;
}

export interface RecognitionResult {
  stepUpRequired: boolean;
  newDevice: boolean;
  newNetwork: boolean;
  reason: string | null;
}

export function assessRecognition(input: RecognitionInput): RecognitionResult {
  if (input.firstLogin) {
    return { stepUpRequired: false, newDevice: true, newNetwork: true, reason: "first recorded login" };
  }

  const known = parseKnownDevices(input.knownDeviceHashes);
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
