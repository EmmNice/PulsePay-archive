/**
 * HTTP surface configuration.
 *
 * Three independently deployable frontends talk to this API — the merchant dashboard,
 * the admin console and checkout — and each is a separate origin. So the allow-list is
 * configuration, and it FAILS CLOSED: an unset variable allows no browser origin at
 * all rather than allowing every one.
 *
 * That default is the opposite of convenient, and it is the right way round. A
 * permissive default is invisible in staging (where everything is same-origin anyway)
 * and becomes `Access-Control-Allow-Origin: *` on a production API that returns
 * payment data.
 */
import { ConfigError, isProduction, optionalString } from "./env.js";

export interface HttpSettings {
  /** Exact origins, scheme and host and port. No wildcards, no suffix matching. */
  readonly allowedOrigins: readonly string[];
  /** Refuse plaintext requests. Off only in development. */
  readonly requireHttps: boolean;
  /** How many requests one credential may make per window. */
  readonly rateLimit: { readonly max: number; readonly windowMs: number };
  /**
   * How many attempts one IP may make against the unauthenticated auth endpoints per
   * window. Stricter than the per-credential limit because these are the brute-force
   * surface, and there is no credential to key on yet — so the key is the IP.
   */
  readonly authRateLimit: { readonly max: number; readonly windowMs: number };
  /**
   * Whether a forwarded protocol header is trusted.
   *
   * Only true behind a proxy we control. `X-Forwarded-Proto` is client-settable, so
   * trusting it on a directly exposed service lets any caller claim TLS and defeat the
   * HTTPS guard by asserting it was already satisfied.
   */
  readonly trustProxy: boolean;
  /**
   * `SameSite` for the session cookie.
   *
   * `lax` is the default and is correct when the API and the frontends are subdomains
   * of one registrable domain (api.pulsepay.com, dashboard.pulsepay.com) — those are
   * same-site, so the cookie is sent on their cross-subdomain XHR and the narrower
   * attribute holds. `none` is required only for a genuinely cross-domain deployment,
   * and it forces `Secure`; the Origin allow-list CSRF check in the transport stage is
   * what makes `none` safe.
   */
  readonly sessionCookieSameSite: "lax" | "none";
}

const DEFAULT_RATE_LIMIT_MAX = 300;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
/**
 * The default per-IP cap on unauthenticated auth attempts.
 *
 * Deliberately a secondary defence: per-account lockout (Phase 3) is the primary brake on
 * guessing one account's password. This caps how fast one IP can spray attempts across
 * many accounts — credential stuffing — without depending on a shared store. A production
 * deployment behind many instances should tune this down (per process, the effective
 * ceiling is N × max) once a shared limiter store lands (OPS-RATE-LIMIT-STORE).
 */
const DEFAULT_AUTH_RATE_LIMIT_MAX = 60;

function parseOrigins(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  const origins = raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  for (const origin of origins) {
    if (origin === "*") {
      /*
       * Refused outright rather than honoured.
       *
       * A wildcard on a credentialed API is not a loosening, it is a hole: any page
       * the merchant visits could read their payment data. Browsers already refuse to
       * combine `*` with credentials, so a deployment configured this way would fail
       * confusingly at the browser instead of loudly here.
       */
      throw new ConfigError(
        'COLLECT_CORS_ALLOWED_ORIGINS must not contain "*". This API returns payment ' +
          "data and requires credentials; list each frontend origin explicitly.",
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new ConfigError(
        `COLLECT_CORS_ALLOWED_ORIGINS contains "${origin}", which is not a valid origin. ` +
          "Expected a scheme and host, e.g. https://dashboard.example.com.",
      );
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      // An "origin" with a path never matches the browser's `Origin` header, so it
      // would silently allow nothing while appearing configured.
      throw new ConfigError(
        `COLLECT_CORS_ALLOWED_ORIGINS entry "${origin}" must be an origin only, with no path.`,
      );
    }
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && isProduction()) {
      throw new ConfigError(
        `COLLECT_CORS_ALLOWED_ORIGINS entry "${origin}" is not HTTPS. A production ` +
          "frontend origin must be HTTPS or the session cookie is sent in the clear.",
      );
    }
  }
  return origins;
}

function parsePositiveInteger(name: string, raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer, received "${raw}".`);
  }
  return parsed;
}

export function readHttpSettings(): HttpSettings {
  const production = isProduction();
  return {
    allowedOrigins: parseOrigins(optionalString("COLLECT_CORS_ALLOWED_ORIGINS")),
    // Development is the only environment where plaintext is tolerated, and it is
    // tolerated because the alternative is every developer running a local CA.
    requireHttps: optionalString("COLLECT_REQUIRE_HTTPS")
      ? optionalString("COLLECT_REQUIRE_HTTPS") === "true"
      : production,
    rateLimit: {
      max: parsePositiveInteger(
        "COLLECT_RATE_LIMIT_MAX",
        optionalString("COLLECT_RATE_LIMIT_MAX"),
        DEFAULT_RATE_LIMIT_MAX,
      ),
      windowMs: parsePositiveInteger(
        "COLLECT_RATE_LIMIT_WINDOW_MS",
        optionalString("COLLECT_RATE_LIMIT_WINDOW_MS"),
        DEFAULT_RATE_LIMIT_WINDOW_MS,
      ),
    },
    authRateLimit: {
      max: parsePositiveInteger(
        "COLLECT_AUTH_RATE_LIMIT_MAX",
        optionalString("COLLECT_AUTH_RATE_LIMIT_MAX"),
        DEFAULT_AUTH_RATE_LIMIT_MAX,
      ),
      windowMs: parsePositiveInteger(
        "COLLECT_AUTH_RATE_LIMIT_WINDOW_MS",
        optionalString("COLLECT_AUTH_RATE_LIMIT_WINDOW_MS"),
        DEFAULT_RATE_LIMIT_WINDOW_MS,
      ),
    },
    trustProxy: optionalString("COLLECT_TRUST_PROXY") === "true",
    sessionCookieSameSite: parseSameSite(optionalString("COLLECT_SESSION_COOKIE_SAMESITE")),
  };
}

function parseSameSite(raw: string | undefined): "lax" | "none" {
  if (raw === undefined) return "lax";
  if (raw === "lax" || raw === "none") return raw;
  throw new ConfigError(
    `COLLECT_SESSION_COOKIE_SAMESITE must be "lax" or "none", received "${raw}".`,
  );
}
