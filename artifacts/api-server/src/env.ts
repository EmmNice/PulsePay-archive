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
