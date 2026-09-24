import { Platform } from "react-native";

const PULSEPAY_PUBLIC_KEY_HASHES = [
  "kIdp6NNEd8wsugYyyIYFsi1ylMCED3hZbSR8ZFsa/A4=",
  "mEflZT5enoR1FuXLgYYGqnVEoZvmf9c2bVBpiOjYQ0c=",

  "nWN7PSep5XDQdge5zK24CnCRXHr3KvzhKEGxsdqCX9E=",
  "fk6IOKit1ild5647BH06ujSIq5XbCgqlbYl6ANhhi88=",
  "C5+lpZ7tcVwmwQIMcRtPbsQtWLABXhQzejna0wHFr8M=",
] as const;

const SSL_PINNING_ENABLED = ["1", "true", "on"].includes(
  (process.env.EXPO_PUBLIC_SSL_PINNING ?? "").trim().toLowerCase(),
);

export function isPinningEnabled(): boolean {
  return SSL_PINNING_ENABLED;
}

const PIN_EXPIRATION_DATE = "2027-06-01";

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
