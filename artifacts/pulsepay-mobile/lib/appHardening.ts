import { Platform } from "react-native";

/*
 * CA-level pins: the Amazon Trust Services roots that sign every ACM certificate CloudFront serves
 * for pulsepay.com.ng (live chain checked 2026-11-01: leaf <- Amazon RSA 2048 M01 <- Amazon Root
 * CA 1 <- Starfield Services Root G2). Pinning the roots, not the leaf or the intermediate, means
 * ACM's automatic renewals and its intermediate rotation (M01..M04) cannot lock anyone out.
 *
 * The five hashes that were here before matched NO certificate in the live chain: turning pinning
 * on with them would have refused every request from every phone.
 */
const PULSEPAY_PUBLIC_KEY_HASHES = [
  "++MBgDH5WGvL9Bcn5Be30cRcL0f5O+NyoXuWtQdX1aI=", // Amazon Root CA 1 (RSA 2048) — live chain
  "f0KW/FtqTjs108NpYj42SrGvOB2PpxIVM8nWxjPqJGE=", // Amazon Root CA 2 (RSA 4096)
  "NqvDJlas/GRcYbcWE8S/IceH9cq77kg0jVhZeAPXq8k=", // Amazon Root CA 3 (ECC P-256)
  "9+ze1cZgR9KO1kZrVDxA4HQ6voHRCSVNz4RdTCx4U8U=", // Amazon Root CA 4 (ECC P-384)
  "KwccWaCgrnaw6tsrrSO61FgLacNgG2MMLq8GE6+oP5I=", // Starfield Services Root CA G2 — live chain
  // Older Android trust stores lack the Amazon roots and anchor the same chain at the Starfield
  // Class 2 root that cross-signs Starfield Services G2.
  "FfFKxFycfaIz00eRZOgTf+Ne4POK6FgYPwhBDqgqxLQ=", // Starfield Class 2 Certification Authority
] as const;

const SSL_PINNING_ENABLED = ["1", "true", "on"].includes(
  (process.env.EXPO_PUBLIC_SSL_PINNING ?? "").trim().toLowerCase(),
);

export function isPinningEnabled(): boolean {
  return SSL_PINNING_ENABLED;
}

const PIN_EXPIRATION_DATE = "2028-06-01";

const PULSEPAY_HOST = "pulsepay.com.ng";

const PIN_INIT_TIMEOUT_MS = 4_000;

let pinningInitialized = false;

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} did not settle within ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isPinInitTimeout(error: unknown): boolean {
  return error instanceof Error && / did not settle within \d+ms$/.test(error.message);
}

export type SslPinningInitResult =
  | { enabled: true }
  | {
      enabled: false;
      reason:
        | "disabled"
        | "unsupported_platform"
        | "native_module_unavailable"
        | "timeout"
        | "error";
      error?: unknown;
    };

export async function initializeAppTransportSecurity(): Promise<SslPinningInitResult> {
  if (!SSL_PINNING_ENABLED) {
    return { enabled: false, reason: "disabled" };
  }

  if (Platform.OS === "web") {
    return { enabled: false, reason: "unsupported_platform" };
  }
  if (pinningInitialized) return { enabled: true };

  try {
    const { isSslPinningAvailable, initializeSslPinning } = await import(
      "react-native-ssl-public-key-pinning"
    );

    if (!isSslPinningAvailable()) {
      return { enabled: false, reason: "native_module_unavailable" };
    }

    await withTimeout(
      initializeSslPinning({
        [PULSEPAY_HOST]: {
          includeSubdomains: true,
          publicKeyHashes: [...PULSEPAY_PUBLIC_KEY_HASHES],
          expirationDate: PIN_EXPIRATION_DATE,
        },
      }),
      PIN_INIT_TIMEOUT_MS,
      "initializeSslPinning",
    );
    pinningInitialized = true;
    return { enabled: true };
  } catch (error) {
    if (isPinInitTimeout(error)) {
      return { enabled: false, reason: "timeout", error };
    }
    return { enabled: false, reason: "error", error };
  }
}

export type CompromisedDeviceCheck =
  | { compromised: false }
  | { compromised: true; reason: string };

export function checkCompromisedDevice(): CompromisedDeviceCheck {
  if (Platform.OS === "web") return { compromised: false };

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const JailMonkey = require("jail-monkey").default;

    if (JailMonkey.isJailBroken()) {
      return {
        compromised: true,
        reason:
          Platform.OS === "ios"
            ? "This device appears to be jailbroken."
            : "This device appears to be rooted.",
      };
    }
    return { compromised: false };
  } catch {
    return { compromised: false };
  }
}
