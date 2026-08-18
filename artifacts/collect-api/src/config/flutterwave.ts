/**
 * Flutterwave configuration.
 *
 * SEPARATE VARIABLES FROM THE CONSUMER PLATFORM. Everything here is
 * `COLLECT_FLW_*`. The consumer app's `FLW_*` variables belong to a different
 * product with a deliberately narrow authorised scope (wallet funding by card and
 * bill payments), and reusing them would silently widen that scope and commingle
 * two products' settlement reporting. Reading them is prohibited.
 *
 * THE ENVIRONMENT IS ASSERTED, NOT INFERRED
 *
 *   Flutterwave v3 has no separate sandbox host: both environments are
 *   `api.flutterwave.com`, and "test mode" is expressed only by which secret key
 *   you hold. Nothing about the deployment reveals which it is.
 *
 *   So the key's own prefix is checked against `COLLECT_APP_ENV` and a mismatch
 *   refuses to construct. Without that check, pasting a live key into the sandbox
 *   deployment would move real money against test data, and pasting a test key
 *   into production would silently accept payments that do not exist. The consumer
 *   platform infers liveness from the prefix; this asserts agreement between the
 *   two, which is strictly stronger.
 *
 * MISSING CREDENTIALS ARE NOT A CRASH
 *
 *   An unconfigured provider is a legitimate state — we do not have sandbox
 *   credentials yet (`FLW-CRED`). So this returns a discriminated union rather
 *   than throwing at import: the service boots, reports the provider as
 *   unavailable through diagnostics, and every provider call fails closed with a
 *   named configuration error. What it never does is fall back to a synthetic
 *   success.
 */
import {
  ConfigError,
  type DataEnvironment,
  appEnvironment,
  dataEnvironment,
  optionalString,
  requireEnum,
} from "./env.js";

export const MERCHANT_STRUCTURES = [
  "collection_subaccount_split",
  "payout_subaccount_wallet",
  "platform_of_record",
] as const;
export type MerchantStructure = (typeof MERCHANT_STRUCTURES)[number];

export const EGRESS_MODES = ["direct", "proxy"] as const;
export type EgressMode = (typeof EGRESS_MODES)[number];

export const VA_MODES = ["dynamic_only", "dynamic_and_static"] as const;
export type VaMode = (typeof VA_MODES)[number];

export interface FlutterwaveCredentials {
  readonly secretKey: string;
  readonly publicKey: string | null;
  /** Shared secret Flutterwave echoes in the webhook header. */
  readonly secretHash: string | null;
}

export interface FlutterwaveSettings {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly environment: DataEnvironment;
  /** Namespaces our references so Collect and consumer events cannot cross. */
  readonly referencePrefix: string;
  readonly vaMode: VaMode;
  readonly egress: { readonly mode: EgressMode; readonly proxyUrl: string | null };
}

export type FlutterwaveConfig =
  | { readonly configured: true; readonly credentials: FlutterwaveCredentials; readonly settings: FlutterwaveSettings }
  | { readonly configured: false; readonly reason: string; readonly missing: readonly string[] };

const DEFAULT_BASE_URL = "https://api.flutterwave.com";
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Which environment a secret key belongs to, from its prefix alone.
 *
 * Test keys carry `_TEST` in the prefix; live keys do not. Returns null for
 * anything that is not recognisably a Flutterwave secret key, so a truncated or
 * pasted-wrong value is a configuration error rather than a coin flip.
 */
export function environmentOfSecretKey(key: string): DataEnvironment | null {
  const trimmed = key.trim();
  if (!trimmed.startsWith("FLWSECK")) return null;
  if (trimmed.includes("_TEST")) return "sandbox";
  // `FLWSECK-…` with no _TEST segment is a live key.
  if (trimmed.startsWith("FLWSECK-")) return "production";
  return null;
}

export class KeyEnvironmentMismatchError extends ConfigError {
  override readonly name = "KeyEnvironmentMismatchError";
}

/**
 * Refuse a key that contradicts the declared environment.
 *
 * Deliberately a hard failure at construction rather than a per-request check:
 * a deployment holding the wrong key is misconfigured, and should not serve
 * traffic while looking healthy.
 */
export function assertKeyMatchesEnvironment(
  secretKey: string,
  environment: DataEnvironment,
): void {
  const keyEnvironment = environmentOfSecretKey(secretKey);

  if (keyEnvironment === null) {
    throw new KeyEnvironmentMismatchError(
      "COLLECT_FLW_SECRET_KEY is not a recognisable Flutterwave secret key. " +
        "Expected a value beginning FLWSECK_TEST- for sandbox or FLWSECK- for live. " +
        "The value is not logged.",
    );
  }

  if (keyEnvironment !== environment) {
    throw new KeyEnvironmentMismatchError(
      `COLLECT_FLW_SECRET_KEY is a ${keyEnvironment === "production" ? "LIVE" : "TEST"} key ` +
        `but COLLECT_APP_ENV resolves to the ${environment} data environment. ` +
        `Flutterwave v3 uses one host for both, so the key is the only thing that ` +
        `distinguishes them — a mismatch would ${
          keyEnvironment === "production"
            ? "move real money against test data"
            : "accept payments that do not exist"
        }. Refusing to start.`,
    );
  }
}

function parseTimeout(): number {
  const raw = optionalString("COLLECT_FLW_TIMEOUT_MS");
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 120_000) {
    throw new ConfigError(
      `COLLECT_FLW_TIMEOUT_MS must be an integer between 1000 and 120000, received "${raw}".`,
    );
  }
  return parsed;
}

/**
 * Read the configuration.
 *
 * `environment` is passed in by the caller in tests; in production it derives from
 * `COLLECT_APP_ENV`, which is validated against an allow-list and never inferred.
 */
export function readFlutterwaveConfig(
  environment: DataEnvironment = dataEnvironment(appEnvironment()),
): FlutterwaveConfig {
  const secretKey = optionalString("COLLECT_FLW_SECRET_KEY");
  const secretHash = optionalString("COLLECT_FLW_SECRET_HASH");

  const missing: string[] = [];
  if (!secretKey) missing.push("COLLECT_FLW_SECRET_KEY");
  // The webhook secret is listed separately because a deployment can legitimately
  // make outbound calls without yet being able to receive callbacks — but it must
  // be visible as missing, since without it every real delivery is rejected.
  if (!secretHash) missing.push("COLLECT_FLW_SECRET_HASH");

  if (!secretKey) {
    return {
      configured: false,
      reason:
        "Flutterwave credentials are not configured. Provider calls will fail closed " +
        "with a named error rather than returning a synthetic result. " +
        "See docs/payment-collection/EXTERNAL-DEPENDENCIES.md → FLW-CRED.",
      missing,
    };
  }

  assertKeyMatchesEnvironment(secretKey, environment);

  const egressMode = (optionalString("COLLECT_FLW_EGRESS_MODE") ?? "direct") as EgressMode;
  if (!(EGRESS_MODES as readonly string[]).includes(egressMode)) {
    throw new ConfigError(
      `COLLECT_FLW_EGRESS_MODE must be one of: ${EGRESS_MODES.join(", ")}.`,
    );
  }
  const proxyUrl = optionalString("COLLECT_FLW_EGRESS_PROXY_URL") ?? null;
  if (egressMode === "proxy" && !proxyUrl) {
    throw new ConfigError(
      "COLLECT_FLW_EGRESS_PROXY_URL is required when COLLECT_FLW_EGRESS_MODE is \"proxy\".",
    );
  }

  const vaMode = (optionalString("COLLECT_VA_MODE") ?? "dynamic_only") as VaMode;
  if (!(VA_MODES as readonly string[]).includes(vaMode)) {
    throw new ConfigError(`COLLECT_VA_MODE must be one of: ${VA_MODES.join(", ")}.`);
  }

  return {
    configured: true,
    credentials: {
      secretKey,
      publicKey: optionalString("COLLECT_FLW_PUBLIC_KEY") ?? null,
      secretHash: secretHash ?? null,
    },
    settings: {
      baseUrl: (optionalString("COLLECT_FLW_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      timeoutMs: parseTimeout(),
      environment,
      referencePrefix: optionalString("COLLECT_FLW_REFERENCE_PREFIX") ?? "PPC",
      vaMode,
      egress: { mode: egressMode, proxyUrl },
    },
  };
}

/**
 * Which merchant-structure model to use.
 *
 * No default. Prompt §7 says the platform model uses a v3 subaccount structure,
 * and `FLW-MERCHANT-STRUCTURE` records that we do not yet know **which** of the
 * two documented products that means — they have different money flows. Guessing
 * would produce a working-looking integration that settles funds the wrong way.
 */
export function merchantStructure(): MerchantStructure {
  return requireEnum(
    "COLLECT_FLW_MERCHANT_STRUCTURE",
    MERCHANT_STRUCTURES,
    "Flutterwave must confirm which subaccount structure our platform model uses. " +
      "See docs/payment-collection/EXTERNAL-DEPENDENCIES.md → FLW-MERCHANT-STRUCTURE.",
  );
}

/** Whether a structure has been chosen, without throwing. For diagnostics. */
export function merchantStructureOrNull(): MerchantStructure | null {
  const raw = optionalString("COLLECT_FLW_MERCHANT_STRUCTURE");
  return raw && (MERCHANT_STRUCTURES as readonly string[]).includes(raw)
    ? (raw as MerchantStructure)
    : null;
}
