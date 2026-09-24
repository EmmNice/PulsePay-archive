import { looksLikeSandboxUrl } from "../../env";

export type ProviderEnvironment = "sandbox" | "live";

export const PROVIDER_HOSTS = {
  swerv: {
    sandbox: "https://sandbox.swervpay.co/api/v1",
    live: "https://api.swervpay.co/api/v1",
    envVar: "SWERV_BASE_URL",
  },
  vtpass: {
    sandbox: "https://sandbox.vtpass.com",
    live: "https://vtpass.com",
    envVar: "VTPASS_BASE_URL",
  },
  flutterwave: {
    sandbox: "https://api.flutterwave.com",
    live: "https://api.flutterwave.com",
    envVar: "FLW_BASE_URL",
  },
  suregifts: {
    sandbox: "https://staging-onlinebusiness.suregifts.com",
    live: "https://onlinebusiness.suregifts.com",
    envVar: "SUREGIFTS_BASE_URL",
  },
} as const;

export type ProviderKey = keyof typeof PROVIDER_HOSTS;

export function declaredProviderEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ProviderEnvironment {
  return (env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live" ? "live" : "sandbox";
}

export function resolveProviderHost(
  provider: ProviderKey,
  env: NodeJS.ProcessEnv = process.env,
): {
  url: string;
  declared: ProviderEnvironment;
  mismatched: boolean;
  overridden: boolean;
} {
  const spec = PROVIDER_HOSTS[provider];
  const declared = declaredProviderEnvironment(env);
  const override = (env[spec.envVar] ?? "").trim();
  const url = (override || spec[declared]).replace(/\/+$/, "");

  const hostCanRevealEnvironment = spec.sandbox !== spec.live;
  const mismatched = declared === "live" && hostCanRevealEnvironment && looksLikeSandboxUrl(url);

  return { url, declared, mismatched, overridden: !!override };
}

export function assertProviderUsable(
  provider: ProviderKey,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const { url, mismatched } = resolveProviderHost(provider, env);
  if (mismatched) {
    const spec = PROVIDER_HOSTS[provider];
    throw new Error(
      `PROVIDER_ENV is "live" but ${provider} resolves to ${url}, which is a sandbox host. ` +
        `Refusing the call rather than sending real customer money to a test system. ` +
        `Either set ${spec.envVar} to ${spec.live}, or unset it so the live default applies, ` +
        `or set PROVIDER_ENV=sandbox if this deployment is still being validated.`,
    );
  }
  return url;
}

export function providerEnvironmentReport(env: NodeJS.ProcessEnv = process.env) {
  const declared = declaredProviderEnvironment(env);
  const providers = Object.fromEntries(
    (Object.keys(PROVIDER_HOSTS) as ProviderKey[]).map((p) => {
      const r = resolveProviderHost(p, env);
      return [p, { url: r.url, mismatched: r.mismatched, overridden: r.overridden }];
    }),
  );
  return {
    declared,
    consistent: Object.values(providers).every((p) => !p.mismatched),
    providers,
  };
}
