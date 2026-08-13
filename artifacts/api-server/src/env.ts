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
