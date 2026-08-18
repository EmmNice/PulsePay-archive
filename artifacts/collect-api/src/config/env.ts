/**
 * Environment configuration.
 *
 * FAIL CLOSED. Every value is validated against an explicit allow-list or
 * pattern, trimmed first, and the process refuses to start when something
 * required is missing or unrecognised.
 *
 * This is deliberately stricter than "read process.env and hope". In this
 * repository a `NODE_ENV` of `"production "` — one trailing space — silently
 * disabled CORS, cookie `Secure` and HSTS, because the comparison was
 * `=== "production"` and the value merely looked right in a dashboard. Every
 * read here trims, and an unrecognised value is an error rather than a
 * fallthrough to the least-safe branch.
 *
 * The environment is NEVER inferred. Flutterwave v3 has no separate sandbox
 * host, so nothing about the deployment reveals which environment it is; the
 * only source of truth is COLLECT_APP_ENV, stated explicitly.
 */

export const APP_ENVIRONMENTS = ["development", "sandbox", "production"] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

/**
 * The data environment, as opposed to the deployment environment.
 *
 * `development` and `sandbox` deployments both operate on `sandbox` data. Only a
 * `production` deployment touches `production` data. Keeping these as separate
 * concepts means a developer running locally cannot accidentally read live rows
 * even if they hold a live credential.
 */
export const DATA_ENVIRONMENTS = ["sandbox", "production"] as const;
export type DataEnvironment = (typeof DATA_ENVIRONMENTS)[number];

export class ConfigError extends Error {
  // Typed as `string` rather than the literal so subclasses can narrow it. A
  // literal here makes every subclass override a TS2416 error.
  override readonly name: string = "ConfigError";
}

function raw(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function requireString(name: string, hint: string): string {
  const value = raw(name);
  if (value === undefined) {
    throw new ConfigError(`${name} is not set. ${hint}`);
  }
  return value;
}

export function optionalString(name: string): string | undefined {
  return raw(name);
}

export function requireEnum<T extends string>(
  name: string,
  allowed: readonly T[],
  hint: string,
): T {
  const value = raw(name);
  if (value === undefined) {
    throw new ConfigError(
      `${name} is not set. Expected one of: ${allowed.join(", ")}. ${hint}`,
    );
  }
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ConfigError(
      `${name} is "${value}", which is not recognised. Expected one of: ${allowed.join(", ")}. ` +
        `This is rejected rather than defaulted, because guessing the environment is how a ` +
        `deployment ends up silently running with production data or without its security headers.`,
    );
  }
  return value as T;
}

export function appEnvironment(): AppEnvironment {
  return requireEnum(
    "COLLECT_APP_ENV",
    APP_ENVIRONMENTS,
    "It must be stated explicitly and is never inferred from other variables.",
  );
}

export function dataEnvironment(appEnv: AppEnvironment = appEnvironment()): DataEnvironment {
  // development and sandbox both read and write sandbox data. Only a
  // production deployment may touch production rows.
  return appEnv === "production" ? "production" : "sandbox";
}

export function isProduction(appEnv: AppEnvironment = appEnvironment()): boolean {
  return appEnv === "production";
}

/**
 * The connection the application uses at runtime.
 *
 * MUST authenticate as `collect_app`, which is a non-owner, non-superuser role.
 * Row-level security does not apply to a superuser even with FORCE ROW LEVEL
 * SECURITY, so connecting as the database owner would silently disable tenant
 * isolation while every policy still appeared to be in place.
 */
export function databaseUrl(): string {
  return requireString(
    "COLLECT_DATABASE_URL",
    "It must authenticate as the collect_app role — NOT the database owner and not a " +
      "superuser, because row-level security does not apply to either.",
  );
}

/**
 * The connection migrations use.
 *
 * Needs schema-owner rights, which the runtime role deliberately does not have.
 * Falls back to COLLECT_DATABASE_URL only in development, where they are
 * commonly the same local database and requiring two URLs is friction with no
 * safety benefit.
 */
export function migrationDatabaseUrl(appEnv: AppEnvironment = appEnvironment()): string {
  const explicit = raw("COLLECT_MIGRATION_DATABASE_URL");
  if (explicit) return explicit;
  if (appEnv === "development") {
    return requireString(
      "COLLECT_DATABASE_URL",
      "Set COLLECT_MIGRATION_DATABASE_URL, or COLLECT_DATABASE_URL for local development.",
    );
  }
  throw new ConfigError(
    "COLLECT_MIGRATION_DATABASE_URL is not set. Migrations need schema-owner rights, which " +
      "the runtime role must not have. Outside development the two connections must be " +
      "configured separately.",
  );
}
