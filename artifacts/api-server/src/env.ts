export const RAW_NODE_ENV = process.env.NODE_ENV ?? "";

export const NODE_ENV = RAW_NODE_ENV.trim().toLowerCase();

const explicitlyNonProduction = NODE_ENV === "development" || NODE_ENV === "test";

/** Running in an ECS task (the platform sets the task-metadata endpoint). */
const hostedDeployment = isHostedPlatform(process.env);

export const isProduction = NODE_ENV === "production" || (!explicitlyNonProduction && hostedDeployment);

export const productionInferredFromPlatform = isProduction && NODE_ENV !== "production";

export const isDevelopment = NODE_ENV === "development";

export const nodeEnvHasWhitespace = RAW_NODE_ENV !== RAW_NODE_ENV.trim();

export const testModeAllowed = isTestModeAllowed(process.env);

export const testModeRequestedButRefused = isTestModeRefused(process.env);

export function isTestModeAllowed(env: NodeJS.ProcessEnv): boolean {
  return env.ALLOW_TEST_MODE === "true" && !isProductionEnvOf(env);
}

export function isTestModeRefused(env: NodeJS.ProcessEnv): boolean {
  return env.ALLOW_TEST_MODE === "true" && isProductionEnvOf(env);
}

export function mockCardsAllowedIn(env: NodeJS.ProcessEnv): boolean {
  return (env.ALLOW_MOCK_CARDS ?? "false") === "true" && !isProductionEnvOf(env);
}

export function mockCardsRefusedIn(env: NodeJS.ProcessEnv): boolean {
  return (env.ALLOW_MOCK_CARDS ?? "false") === "true" && isProductionEnvOf(env);
}

function isProductionEnvOf(env: NodeJS.ProcessEnv): boolean {
  const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
  return nodeEnv === "production" || isHostedPlatform(env);
}

const SANDBOX_HOST_MARKERS = ["102.216.128.75", "sandbox", "staging", "uat", "localhost", "127.0.0.1"];

export function looksLikeSandboxUrl(url: string): boolean {
  const lowered = url.toLowerCase();
  return SANDBOX_HOST_MARKERS.some((m) => lowered.includes(m));
}

export function resolveProviderBaseUrl(
  name: string,
  configured: string | undefined,
  devDefault: string,
): string {
  const value = (configured ?? "").trim();

  const declaredLive = (process.env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live";

  if (!value) {
    if (isProduction || declaredLive) {
      throw new Error(
        `${name} is not set. Refusing the call: the development fallback for this variable is a ` +
        `sandbox host (${devDefault}), and using it ${declaredLive ? 'with PROVIDER_ENV="live"' : "in production"} ` +
        `would send real customer money and identity data to a test system that answers exactly ` +
        `like the live one. Set ${name}${declaredLive ? ", or set PROVIDER_ENV=sandbox if this deployment is still being validated" : ""}.`,
      );
    }
    return devDefault;
  }

  const unusable = ["localhost", "127.0.0.1"];
  if (isProduction && unusable.some((h) => value.toLowerCase().includes(h))) {
    throw new Error(
      `${name} is set to "${value}", which points at this machine. That cannot be a payment ` +
      `provider on a production deployment. Refusing to start.`,
    );
  }

  if (declaredLive && looksLikeSandboxUrl(value)) {
    throw new Error(
      `PROVIDER_ENV is "live" but ${name} is "${value}", which carries a sandbox/test marker. ` +
      `Refusing the call rather than sending real customer money and identity data to a test ` +
      `system that answers exactly like the live one. Either set ${name} to the production host ` +
      `the provider gave you, or set PROVIDER_ENV=sandbox if this deployment is still being ` +
      `validated.`,
    );
  }

  if (declaredLive && value.startsWith("http://")) {
    throw new Error(
      `PROVIDER_ENV is "live" but ${name} is a plaintext http:// URL ("${value}"). Provider ` +
      `credentials and customer identity data would travel unencrypted. Refusing the call. Ask ` +
      `the provider for an https endpoint, or set PROVIDER_ENV=sandbox while validating.`,
    );
  }

  if (isProduction && !declaredLive && looksLikeSandboxUrl(value)) {
    console.error(
      `[env] CRITICAL: ${name} is "${value}", which looks like a sandbox or test host, and this ` +
      `is a PRODUCTION deployment. If that is 9PSB's sandbox then real customer money and ` +
      `identity data are going to a test system that answers exactly like the live one. ` +
      `Confirm the production host with the provider, then set PROVIDER_ENV=live — which makes ` +
      `this a hard refusal instead of this warning. Not refused automatically here because a ` +
      `wrong refusal would stop every customer transacting.`,
    );
  }

  if (isProduction && !declaredLive && value.startsWith("http://")) {
    console.error(
      `[env] CRITICAL: ${name} is a plaintext http:// URL ("${value}") on a production deployment. ` +
      `Provider credentials and customer identity data travel over this connection unencrypted. ` +
      `Ask the provider for an https endpoint. Setting PROVIDER_ENV=live makes this a hard ` +
      `refusal instead of this warning.`,
    );
  }

  return value.replace(/\/+$/, "");
}

export const PROVIDER_URL_FALLBACKS: Record<string, string | null> = {
  PSB_BASE_URL: null,
  PSB_VAS_BASE_URL: null,
  SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1",
  FLW_BASE_URL: "https://api.flutterwave.com",
  VTPASS_BASE_URL: "https://sandbox.vtpass.com",
  SUREGIFTS_BASE_URL: "https://staging-onlinebusiness.suregifts.com",
};

export function providerUrlWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = [];
  const declaredLive = (env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live";

  const check = (name: string) => {
    const v = (env[name] ?? "").trim();

    if (!v) {
      const fallback = PROVIDER_URL_FALLBACKS[name];

      if (declaredLive && fallback) return;

      if (fallback && looksLikeSandboxUrl(fallback)) {
        warnings.push(
          `${name} is NOT SET, so the code falls back to ${fallback} — a sandbox host. ` +
            `Production is talking to a test system.`,
        );
      } else if (fallback && fallback.startsWith("http://")) {
        warnings.push(`${name} is NOT SET, so the code falls back to ${fallback}, which is plaintext http://`);
      }
      return;
    }

    const willRefuse = declaredLive ? " — PROVIDER_ENV=live, so calls are REFUSED" : "";

    if (looksLikeSandboxUrl(v)) {
      warnings.push(`${name} points at what looks like a sandbox or local host${willRefuse}`);
    } else if (v.startsWith("http://")) {
      warnings.push(`${name} uses plaintext http://${willRefuse}`);
    }
  };
  for (const name of Object.keys(PROVIDER_URL_FALLBACKS)) {
    check(name);
  }
  return warnings;
}

export function lazyProviderBaseUrl(
  name: string,
  read: () => string | undefined,
  devDefault: string,
): () => string {
  let cached: string | null = null;
  return () => {
    if (cached !== null) return cached;
    cached = resolveProviderBaseUrl(name, read(), devDefault);
    return cached;
  };
}

/** True inside an ECS task: the platform always sets the task-metadata endpoint. */
export function isHostedPlatform(env: NodeJS.ProcessEnv): boolean {
  return !!(env.ECS_CONTAINER_METADATA_URI_V4 || env.ECS_CONTAINER_METADATA_URI);
}
