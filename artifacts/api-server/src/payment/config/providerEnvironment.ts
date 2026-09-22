/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Which provider environment this deployment is DECLARED to be talking to.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The problem this solves
 *
 * Sandbox was being selected by ACCIDENT and by INTENT through the same mechanism, so the two were
 * indistinguishable. `SWERV_BASE_URL` unset meant "fall back to sandbox"; `VTPASS_BASE_URL` unset
 * meant the same. Both are correct while an integration is being validated and catastrophic once real
 * customer funds are involved — and nothing recorded which of those situations a given deployment was
 * in. A production deployment therefore talked to `sandbox.swervpay.co` for the whole of its life
 * while reporting every card check as configured.
 *
 * The fix is not to remove the sandbox default. Validating against sandbox before spending real money
 * is the correct engineering order, and the previous docblocks argued for it. The fix is to make the
 * choice EXPLICIT, so that:
 *
 *   · sandbox-because-we-are-still-testing is a stated position, visible in readiness; and
 *   · once `live` is declared, a sandbox host or a missing live credential FAILS CLOSED instead of
 *     silently degrading.
 *
 * ## Going live is a key swap, and nothing else
 *
 * That is the whole design goal. When the live credentials arrive:
 *
 *   1. set `PROVIDER_ENV=live`
 *   2. replace the provider keys with the live ones
 *
 * No code change, no redeploy of a different branch, no per-provider URL to remember — because the
 * live hosts are recorded here and selected by the declaration. And if a key is missed, the affected
 * provider refuses to operate and says so, rather than quietly answering from a test system.
 *
 * ## Why `sandbox` is the default
 *
 * An unset `PROVIDER_ENV` means sandbox. A deployment that forgets to declare itself gets the
 * environment where mistakes cost nothing. The failure mode of the opposite default — forgetting to
 * declare and therefore going live — is real customer money moved by untested code.
 */
import { looksLikeSandboxUrl } from "../../env";

export type ProviderEnvironment = "sandbox" | "live";

/**
 * The base URL each provider uses in each environment.
 *
 * Sourced from the providers' own documentation and, for Swerv, confirmed by probing both hosts with
 * the account's credentials. An explicit `*_BASE_URL` still overrides the entry here — a provider that
 * moves a host, or a local stub during development, must not require a code change.
 */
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
    /*
     * Flutterwave has ONE host for both environments; test versus live is decided by which secret key
     * is presented (`FLWSECK_TEST-…` versus `FLWSECK-…`). So the URL is the same in both columns, and
     * `paymentConfig.flutterwave.isLive` remains the authority on which mode is active. Recorded here
     * rather than omitted so the table is a complete answer to "where does each provider point".
     */
    sandbox: "https://api.flutterwave.com",
    live: "https://api.flutterwave.com",
    envVar: "FLW_BASE_URL",
  },
  /*
   * Gift-card vouchers. Two genuinely separate hosts, per the provider's own integration guide, and
   * the sandbox one is distinguished only by a `staging-` PREFIX rather than a subdomain — which is
   * worth stating because `looksLikeSandboxUrl` keys off tokens like "sandbox"/"staging" and this
   * host is the reason the prefix form has to be recognised as well as the subdomain form.
   */
  suregifts: {
    sandbox: "https://staging-onlinebusiness.suregifts.com",
    live: "https://onlinebusiness.suregifts.com",
    envVar: "SUREGIFTS_BASE_URL",
  },
} as const;

export type ProviderKey = keyof typeof PROVIDER_HOSTS;

/** Read the declared environment. Anything other than an explicit `live` is sandbox. */
export function declaredProviderEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ProviderEnvironment {
  return (env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live" ? "live" : "sandbox";
}

/**
 * The base URL a provider will actually use, and whether that is consistent with the declaration.
 *
 * Never throws: readiness has to be able to report a broken configuration, and a diagnostic endpoint
 * that dies on the problem it exists to describe is useless. The refusal belongs at the call site —
 * see `assertProviderUsable`.
 */
export function resolveProviderHost(
  provider: ProviderKey,
  env: NodeJS.ProcessEnv = process.env,
): {
  url: string;
  declared: ProviderEnvironment;
  /** True when a `live` declaration is being served by a sandbox host. */
  mismatched: boolean;
  /** True when the URL came from an explicit environment variable rather than the table. */
  overridden: boolean;
} {
  const spec = PROVIDER_HOSTS[provider];
  const declared = declaredProviderEnvironment(env);
  const override = (env[spec.envVar] ?? "").trim();
  const url = (override || spec[declared]).replace(/\/+$/, "");

  /*
   * Flutterwave shares a host between environments, so a URL test cannot detect a mismatch for it —
   * the secret key is what differs. Excluded explicitly rather than silently passing, so that reading
   * this code tells you why.
   */
  const hostCanRevealEnvironment = spec.sandbox !== spec.live;
  const mismatched = declared === "live" && hostCanRevealEnvironment && looksLikeSandboxUrl(url);

  return { url, declared, mismatched, overridden: !!override };
}

/**
 * Refuse to use a provider whose configuration contradicts the declared environment.
 *
 * Called from the provider client on first use, not at import: the same reasoning as
 * `resolveProviderBaseUrl` — a process that dies during import cannot serve `/health` or
 * `/api/diag/readiness`, so the operator gets a container that will not start and no way to ask it
 * why. Failing at first USE is equally absolute; no request reaches a sandbox from a live deployment.
 */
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

/** Every provider's resolved position, for readiness and the provider-readiness matrix. */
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
    /** True when the declaration is `live` and every provider agrees with it. */
    consistent: Object.values(providers).every((p) => !p.mismatched),
    providers,
  };
}
