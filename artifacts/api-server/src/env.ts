/**
 * Normalised environment mode.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * The live deployment had NODE_ENV set to `"production "` — with a trailing
 * space. Every `process.env.NODE_ENV === "production"` check in the codebase
 * therefore evaluated FALSE on a production deployment, silently disabling:
 *
 *   - `secure` and `SameSite=None` on the session cookie (oidcAuth.ts), which is
 *     also why the cross-origin admin portal could not use cookies at all
 *   - the HSTS response header (security.ts)
 *   - production logging (lib/logger.ts)
 *   - and, before it was made opt-in, the strict CORS allowlist
 *
 * One invisible character turned off several protections at once, and nothing
 * reported it. Comparing a trimmed value removes the whole class of failure.
 *
 * Trailing whitespace in env vars is a routine copy-paste artefact, so this is a
 * realistic input, not a hypothetical one.
 */

/** Raw value, exactly as configured — useful for diagnostics. */
export const RAW_NODE_ENV = process.env.NODE_ENV ?? "";

/** Whitespace-trimmed, lowercased environment name. */
export const NODE_ENV = RAW_NODE_ENV.trim().toLowerCase();

/**
 * True when this is a production deployment.
 *
 * Use this instead of comparing `process.env.NODE_ENV` directly, so a stray
 * space or capital letter cannot switch protections off.
 */
export const isProduction = NODE_ENV === "production";

/** True only for explicit local development. */
export const isDevelopment = NODE_ENV === "development";

/** Reports whether the configured value needed cleaning, for startup logging. */
export const nodeEnvHasWhitespace = RAW_NODE_ENV !== RAW_NODE_ENV.trim();


/**
 * Whether sandbox test-mode shortcuts may run.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `ALLOW_TEST_MODE=true` enables shortcuts that fabricate state a real customer
 * would have to earn: skipping an email OTP, revealing a fixed OTP, crediting a
 * wallet with no payment behind it. Several of those were guarded by
 * `process.env.ALLOW_TEST_MODE === "true"` ALONE.
 *
 * That is not sufficient, and it was not a hypothetical: the live production
 * deployment was found running with `ALLOW_TEST_MODE=true`. `/api/auth/test-verify`
 * was therefore reachable, unauthenticated, in production — anyone could mark any
 * pending account email-verified without ever receiving the OTP. The function
 * that emits the fixed sandbox OTP carried a comment asserting it was
 * "impossible in production, where ALLOW_TEST_MODE is off", which was simply not
 * true of the running system.
 *
 * An operator flag is the wrong single line of defence for something that
 * fabricates identity or money: flags get copied between environments, and the
 * cost of getting it wrong is not symmetric. Requiring the environment to also
 * not be production means a mistaken flag is inert where it matters.
 *
 * Use this for every switch that fabricates state. Do NOT reintroduce a bare
 * `process.env.ALLOW_TEST_MODE === "true"` check.
 */
export const testModeAllowed = isTestModeAllowed(process.env);

/**
 * True when the operator asked for test mode but the environment refuses it.
 * Reported at startup and in the readiness report, so a misconfigured deployment
 * is visible rather than silently behaving differently from what the operator
 * expects.
 */
export const testModeRequestedButRefused = isTestModeRefused(process.env);

/**
 * Same decision, over an injected environment.
 *
 * `computeReadiness` is deliberately a pure function of the env it is handed so
 * the whole configuration matrix is testable. These take the env explicitly so
 * that report and the live constants above cannot diverge.
 */
export function isTestModeAllowed(env: NodeJS.ProcessEnv): boolean {
  return env.ALLOW_TEST_MODE === "true" && !isProductionEnvOf(env);
}

export function isTestModeRefused(env: NodeJS.ProcessEnv): boolean {
  return env.ALLOW_TEST_MODE === "true" && isProductionEnvOf(env);
}

/** Trimmed, case-insensitive production check over an injected env. */
function isProductionEnvOf(env: NodeJS.ProcessEnv): boolean {
  return (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}


/**
 * Provider base URLs, with production refusing sandbox fallbacks.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `PSB_BASE_URL` and `PSB_VAS_BASE_URL` defaulted to `http://102.216.128.75:9090`
 * — the 9PSB SANDBOX host, over plain HTTP. If the variable was absent or
 * misspelled in production, PulsePay would silently point every wallet, transfer
 * and bill operation at a test host and they would appear to succeed: accounts
 * created, transfers accepted, balances updated. Nothing would surface the
 * mistake, because the sandbox answers exactly like production.
 *
 * That is the single worst go-live failure available to this codebase, and it
 * needed no misconfiguration beyond forgetting one variable.
 *
 * Two rules now:
 *
 *   1. In production a sandbox default is never used. The variable is required,
 *      and its absence stops the boot rather than redirecting money.
 *   2. In production a plaintext `http://` provider URL is refused. Credentials and
 *      customer identity data travel on these connections.
 *
 * Sandbox and local development keep the convenient default, because that is where
 * it is genuinely convenient and where the cost of being wrong is zero.
 */

/** A known sandbox/test host that must never be reached from production. */
const SANDBOX_HOST_MARKERS = ["102.216.128.75", "sandbox", "staging", "uat", "localhost", "127.0.0.1"];

export function looksLikeSandboxUrl(url: string): boolean {
  const lowered = url.toLowerCase();
  return SANDBOX_HOST_MARKERS.some((m) => lowered.includes(m));
}

/**
 * Resolve a provider base URL.
 *
 * @param name       the environment variable name, for error messages
 * @param configured the value read from the environment
 * @param devDefault the fallback used ONLY outside production
 */
export function resolveProviderBaseUrl(
  name: string,
  configured: string | undefined,
  devDefault: string,
): string {
  const value = (configured ?? "").trim();

  /*
   * NOTE ON WHEN THIS THROWS
   *
   * Callers must invoke this LAZILY — inside the request path, not at module load.
   * See `lazyProviderBaseUrl` below.
   *
   * Throwing at import time would stop the process before it could serve /health
   * or /api/diag/readiness, so an operator would get a container that dies on
   * startup with the reason only in logs, and no way to ask the running system what
   * was wrong. Failing on first USE keeps the refusal absolute — no request ever
   * reaches a sandbox from production — while still letting the app boot far enough
   * to say why it cannot work.
   */

  if (!value) {
    if (isProduction) {
      throw new Error(
        `${name} is not set. Refusing to start: the development fallback for this variable is a ` +
        `sandbox host (${devDefault}), and using it in production would send real customer money ` +
        `and identity data to a test system that answers exactly like the live one. Set ${name}.`,
      );
    }
    return devDefault;
  }

  /*
   * WHAT IS REFUSED vs WHAT IS SHOUTED ABOUT
   *
   * A deliberately narrow line, drawn after this guard was deployed and the live
   * readiness report showed PSB_BASE_URL already set to a host matching a sandbox
   * marker.
   *
   * REFUSED: only values that can never be a real provider in production —
   * localhost and 127.0.0.1. There is no reading of those that is correct.
   *
   * NOT refused: an IP literal, a plaintext http:// URL, or a hostname containing
   * "sandbox"/"staging"/"uat". Each is very probably wrong, but I cannot verify
   * from here which host a given provider serves production from — 9PSB's WaaS is
   * reachable on a bare IP and their own documentation uses one as the example. A
   * refusal based on a guess would stop every customer transacting, which is a
   * worse outcome than the misconfiguration it was trying to prevent.
   *
   * Those cases raise a CRITICAL warning at boot and in /api/diag/readiness
   * instead, so the operator is told loudly and can confirm the host with the
   * provider. Refusing to guess is the point.
   */
  const unusable = ["localhost", "127.0.0.1"];
  if (isProduction && unusable.some((h) => value.toLowerCase().includes(h))) {
    throw new Error(
      `${name} is set to "${value}", which points at this machine. That cannot be a payment ` +
      `provider on a production deployment. Refusing to start.`,
    );
  }

  if (isProduction && looksLikeSandboxUrl(value)) {
    console.error(
      `[env] CRITICAL: ${name} is "${value}", which looks like a sandbox or test host, and this ` +
      `is a PRODUCTION deployment. If that is 9PSB's sandbox then real customer money and ` +
      `identity data are going to a test system that answers exactly like the live one. ` +
      `Confirm the production host with the provider. Not refused automatically because a wrong ` +
      `refusal would stop every customer transacting.`,
    );
  }

  if (isProduction && value.startsWith("http://")) {
    console.error(
      `[env] CRITICAL: ${name} is a plaintext http:// URL ("${value}") on a production deployment. ` +
      `Provider credentials and customer identity data travel over this connection unencrypted. ` +
      `Ask the provider for an https endpoint.`,
    );
  }

  return value.replace(/\/+$/, "");
}

/**
 * Report, without throwing, whether any provider URL is pointing somewhere it
 * should not be. Used by the readiness endpoint so the problem is visible from
 * outside the container before anyone tries to go live.
 */
export function providerUrlWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = [];
  const check = (name: string) => {
    const v = (env[name] ?? "").trim();
    if (!v) return;
    if (looksLikeSandboxUrl(v)) warnings.push(`${name} points at what looks like a sandbox or local host`);
    else if (v.startsWith("http://")) warnings.push(`${name} uses plaintext http://`);
  };
  for (const name of ["PSB_BASE_URL", "PSB_VAS_BASE_URL", "ALLAWEE_BASE_URL", "FLW_BASE_URL"]) {
    check(name);
  }
  return warnings;
}


/**
 * A provider base URL resolved on first use and then cached.
 *
 * Deliberately lazy. Resolving at module load would throw during import on a
 * production deploy with a missing variable, killing the process before it could
 * serve /health or /api/diag/readiness — so the operator gets a container that
 * dies on startup and no way to ask the running system what is wrong. It also
 * breaks the bundle-boot CI gate, which exists precisely to prove the production
 * bundle can start without real credentials.
 *
 * Failing on first use is just as absolute: no request ever reaches a sandbox host
 * from production, because every call site goes through this. The difference is that
 * the app boots, reports itself unhealthy, and names the variable.
 */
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
