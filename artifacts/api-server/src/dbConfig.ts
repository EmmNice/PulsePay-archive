import { readFileSync } from "node:fs";

/**
 * Database connection configuration, as pure functions.
 *
 * Separated from `db.ts` because `db.ts` constructs a connection pool at import time,
 * which makes it awkward to test: you cannot import it twice with different environment
 * variables. These decisions are worth testing precisely — one of them is the
 * difference between an encrypted connection and a plaintext one carrying every
 * customer's financial data.
 */

export interface SslResolution {
  /** Passed straight to `pg.Pool`. */
  ssl: false | { ca?: string; rejectUnauthorized: boolean };
  /** How the decision was reached, for the boot log. */
  reason: "disabled" | "verified" | "unverified";
  /** Present when the operator should be told to improve the configuration. */
  warning?: string;
}

export interface UrlResolution {
  connectionString: string;
  source: "PRIMARY_DATABASE_URL" | "DATABASE_URL";
}

export interface DbEnv {
  PRIMARY_DATABASE_URL?: string;
  DATABASE_URL?: string;
  DATABASE_CA_CERT?: string;
  DATABASE_CA_CERT_PATH?: string;
  NODE_ENV?: string;
}

/**
 * Pick the connection string, refusing to guess between two different databases.
 *
 * Both variable names are valid ways to configure the database, and they exist for
 * historical reasons. What is not valid is both being set to DIFFERENT values, which is
 * an easy state to reach when migrating provider: the new URL gets added and the old
 * one is left behind. The application would then be configured with two databases and
 * silently use whichever this function preferred — and the other half of the system,
 * anything reading the other variable, would use the other one.
 *
 * Failing to start is much cheaper than discovering weeks later that some writes went
 * to a database nobody is reading.
 */
export function resolveDatabaseUrl(env: DbEnv): UrlResolution {
  const primary = env.PRIMARY_DATABASE_URL?.trim();
  const fallback = env.DATABASE_URL?.trim();

  if (primary && fallback && primary !== fallback) {
    throw new Error(
      "PRIMARY_DATABASE_URL and DATABASE_URL are both set and point at DIFFERENT " +
        "databases. Refusing to start rather than silently pick one.\n\n" +
        "This usually means a connection string from a previous provider was left " +
        "behind during a migration. Delete whichever is stale and keep one.",
    );
  }

  const connectionString = primary || fallback;
  if (!connectionString) {
    throw new Error(
      "No database configured. Set DATABASE_URL (or PRIMARY_DATABASE_URL) to your " +
        "PostgreSQL connection string.",
    );
  }

  return {
    connectionString,
    source: primary ? "PRIMARY_DATABASE_URL" : "DATABASE_URL",
  };
}

/** The `sslmode` query parameter, if the URL has one and parses. */
export function sslModeFrom(url: string): string | null {
  try {
    return new URL(url).searchParams.get("sslmode");
  } catch {
    return null;
  }
}

/** Host, port and database only — never the credentials. For log lines. */
export function describeTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
  } catch {
    return "(unparseable connection string)";
  }
}

/**
 * Decide the TLS settings.
 *
 * This was previously not configured at all, leaving it to whatever `sslmode` happened
 * to be in the URL. That is survivable on a provider that always terminates TLS; it is
 * not on RDS, because **RDS accepts unencrypted connections unless the `rds.force_ssl`
 * parameter is set to 1**. So an omitted `sslmode` meant the database password and
 * every customer's financial data crossed the network in plaintext, and nothing
 * reported it. Verified experimentally: a `pg` pool with `ssl: false` connects happily
 * to a TLS-capable server and `pg_stat_ssl` reports `ssl = false`.
 *
 * Resolution order:
 *
 *   1. `sslmode=disable` — honoured in development, refused in production.
 *   2. A CA supplied via `DATABASE_CA_CERT` or `DATABASE_CA_CERT_PATH` — TLS with the
 *      server certificate verified. The only setting that also defends against
 *      something else answering on the database's address.
 *   3. Otherwise — TLS on, certificate not verified. Encrypted against passive capture
 *      but not against interception, and reported as a warning on every boot.
 *
 * Case 3 is allowed rather than fatal on purpose. Verification cannot be the default
 * without a CA, because Node does not trust the RDS CA out of the box and the
 * connection would be refused — verified experimentally: `ssl: true` with no CA against
 * a self-signed server is rejected with "self-signed certificate". Making that fatal
 * would take a running deployment down at the moment of deploy, which is a worse
 * outcome than an encrypted-but-unverified connection plus a loud warning.
 */
export function resolveSsl(
  url: string,
  env: DbEnv,
  readFile: (p: string) => string = (p) => readFileSync(p, "utf8"),
): SslResolution {
  const isProduction = env.NODE_ENV === "production";

  if (sslModeFrom(url) === "disable") {
    if (isProduction) {
      throw new Error(
        "sslmode=disable is set in the database URL in production. That sends the " +
          "database password and all customer data across the network in plaintext. " +
          "Remove it, or set sslmode=require.",
      );
    }
    return {
      ssl: false,
      reason: "disabled",
      warning: "TLS disabled by sslmode=disable — development only.",
    };
  }

  const inline = env.DATABASE_CA_CERT?.trim();
  const path = env.DATABASE_CA_CERT_PATH?.trim();

  let ca: string | undefined;
  if (inline) {
    ca = inline;
  } else if (path) {
    try {
      ca = readFile(path);
    } catch (err) {
      throw new Error(
        `DATABASE_CA_CERT_PATH is set to "${path}" but the file could not be read: ` +
          `${(err as Error).message}`,
      );
    }
  }

  if (ca) {
    return { ssl: { ca, rejectUnauthorized: true }, reason: "verified" };
  }

  return {
    ssl: { rejectUnauthorized: false },
    reason: "unverified",
    warning:
      "TLS is enabled but the server certificate is NOT verified. The connection is " +
      "encrypted against passive capture, not against interception. Set " +
      "DATABASE_CA_CERT (or DATABASE_CA_CERT_PATH) to the AWS RDS CA bundle for your " +
      "region to enable verification.",
  };
}
