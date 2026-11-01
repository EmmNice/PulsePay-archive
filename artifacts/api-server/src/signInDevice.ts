/*
 * What a person should read under "Device" in a sign-in alert. The Android app's User-Agent is its
 * HTTP library (okhttp), so the app is identified by X-Pulse-Client and, on Android, X-Device-Model
 * (e.g. "Samsung SM-A155F"). iOS cannot read the model without a native module, so an iPhone shows
 * as "iPhone · PulsePay app". A browser shows as "Chrome on Windows", never the raw string.
 */
import { deviceModelFromHeaders } from "./deviceModel.js";

type Headers = Record<string, unknown>;

const one = (v: unknown) => String((Array.isArray(v) ? v[0] : v) ?? "");

function browserOf(ua: string): string | null {
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/.test(ua)) return "Opera";
  if (/SamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/Firefox\/|FxiOS\//.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return null;
}

function osOf(ua: string): string | null {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  if (/Mac OS X|Macintosh/.test(ua)) return "Mac";
  if (/CrOS/.test(ua)) return "Chromebook";
  if (/Linux/.test(ua)) return "Linux";
  return null;
}

/** The HTTP stacks inside the mobile app, which name a library rather than a phone. */
const APP_STACK = /^(okhttp|Dalvik|Expo|CFNetwork|PulsePay|ReactNative)/i;

export function describeSignInDevice(headers: Headers): string {
  const client = one(headers["x-pulse-client"]).toLowerCase();
  const ua = one(headers["user-agent"]).trim();
  const model = deviceModelFromHeaders(headers);

  const isApp = client.startsWith("mobile") || APP_STACK.test(ua);
  if (isApp) {
    const ios = client.includes("ios") || /CFNetwork|Darwin/i.test(ua);
    const android = client.includes("android") || /okhttp|Dalvik/i.test(ua);
    if (model) return `${model} · PulsePay app${android ? " (Android)" : ios ? " (iOS)" : ""}`;
    if (ios) return "iPhone · PulsePay app";
    if (android) return "Android phone · PulsePay app";
    return "PulsePay app";
  }

  const browser = browserOf(ua);
  const os = osOf(ua);
  if (browser && os) return `${browser} on ${os}`;
  if (browser || os) return `${browser ?? "Web browser"}${os ? ` on ${os}` : ""}`;
  return "Unknown device";
}
