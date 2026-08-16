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
  /** Set when the configuration is usable but wants attention. */
  warning?: string;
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

  const connectionString = primary || fallback;
  if (!connectionString) {
    // Nothing to correct and nothing to fall back on, so this one is genuinely fatal.
    throw new Error(
      "No database configured. Set DATABASE_URL (or PRIMARY_DATABASE_URL) to your " +
        "PostgreSQL connection string.",
    );
  }

  /*
   * Divergence is reported, NOT fatal — and the reason is worth writing down, because
   * the first version of this did throw and that was the wrong call.
   *
   * Throwing meant a misconfiguration in an environment variable stopped the process
   * from starting, which stops EVERY deployment, including the one that would fix the
   * variable. On a platform that keeps the previous container running, that presents as
   * "the site is fine but nothing I deploy takes effect" — the worst kind of failure to
   * diagnose. Availability of the deploy pipeline is worth more here than the thing the
   * throw was defending against, because:
   *
   * The application now opens exactly ONE pool, and it reads this resolved value. No
   * runtime code path reads the other variable any more, so two different URLs cannot
   * produce a split-brain at runtime the way they could when `lib/db` had its own pool.
   *
   * What it CAN still affect is `drizzle-kit`, which reads `DATABASE_URL` directly for
   * migrations. If that is the stale one, a migration would be applied to the wrong
   * database — so the warning says exactly that rather than being generic.
   */
  const warning =
    primary && fallback && primary !== fallback
      ? "PRIMARY_DATABASE_URL and DATABASE_URL are set to DIFFERENT databases. The " +
        `application is using PRIMARY_DATABASE_URL (${describeTarget(primary)}) and ` +
        `ignoring DATABASE_URL (${describeTarget(fallback)}).\n` +
        "      This is usually a connection string left behind by a provider " +
        "migration. Delete the stale one: drizzle-kit reads DATABASE_URL directly, so " +
        "while they disagree a migration can be applied to the wrong database."
      : undefined;

  return {
    connectionString,
    source: primary ? "PRIMARY_DATABASE_URL" : "DATABASE_URL",
    warning,
  };
}

/**
 * The characters that must be percent-encoded in the password.
 *
 * Determined by running `pg-connection-string` — the parser `pg` actually uses — against
 * a password containing each candidate character, rather than by reading the URL spec.
 * Only these three throw; `@ : [ ] % + = & \ | ^` and a space all parse fine and yield
 * the correct host.
 *
 * `/` is the one that bites, because AWS generates RDS master passwords from an alphabet
 * that includes it.
 */
export const MUST_ENCODE: ReadonlyArray<[string, string, string]> = [
  ["/", "%2F", "slash"],
  ["?", "%3F", "question mark"],
  ["#", "%23", "hash"],
];

/**
 * Fail early, and readably, when the connection string cannot be parsed at all.
 *
 * `pg-connection-string` parses with `new URL(str, 'postgres://base')` and throws
 * `ERR_INVALID_URL` if that fails. Without this check, that error surfaced from deep
 * inside an ESM import during startup, and every subsequent database call logged its own
 * "Invalid URL" — a rate-limiter table, four migrations, a wallet integrity check — so
 * the log was a wall of consequences with the cause nowhere in it. The deployment then
 * failed its healthcheck and the platform kept the previous container, which is the
 * failure mode where nothing is down and nothing alerts.
 *
 * Diagnosing that from the logs took a real production outage. One line naming the actual
 * problem is worth a great deal here.
 *
 * This IS fatal, unlike the other checks in this file, and deliberately so: an
 * unparseable connection string cannot open a single connection, so there is nothing to
 * degrade to. The distinction that matters is that it fails with an explanation.
 */
export function assertParseableConnectionString(url: string): void {
  try {
    // The same call pg-connection-string makes. The base matters: a string can parse
    // with it and fail without, so checking any other way could disagree with pg.
    new URL(url, "postgres://base");
    return;
  } catch {
    /* fall through to the diagnosis below */
  }

  const offenders = MUST_ENCODE.filter(([ch]) => url.includes(ch));
  const detail = offenders.length
    ? "The password almost certainly contains one of these, unencoded:\n" +
      offenders.map(([ch, enc, name]) => `        ${ch}  (${name})  →  ${enc}`).join("\n")
    : "Check for characters that need percent-encoding:\n" +
      MUST_ENCODE.map(([ch, enc, name]) => `        ${ch}  (${name})  →  ${enc}`).join("\n");

  throw new Error(
    "The database connection string is not a parseable URL, so no connection can be " +
      "opened.\n\n" +
      `      ${detail}\n\n` +
      "      AWS generates RDS passwords from an alphabet that includes \"/\", so this is " +
      "the usual cause after moving to RDS.\n" +
      "      Encode just the password, leaving the rest of the URL alone:\n\n" +
      "        node -e 'const p=process.argv[1];console.log(encodeURIComponent(p))' " +
      "'YOUR_PASSWORD'\n\n" +
      "      Then run `pnpm --filter @workspace/api-server db:doctor` to confirm.",
  );
}

/** The `sslmode` query parameter, if the URL has one and parses. */
export function sslModeFrom(url: string): string | null {
  try {
    return new URL(url).searchParams.get("sslmode");
  } catch {
    return null;
  }
}

/**
 * The AWS region an RDS endpoint lives in, or null if the host is not an RDS endpoint.
 *
 * Taken from the hostname, which for RDS is always
 * `<name>.<hash>.<region>.rds.amazonaws.com`. That is more reliable than reading it from
 * the certificate: the CN there is a free-text string like
 * "Amazon RDS us-east-1 Root CA RSA2048 G1", and the naming has changed between CA
 * generations, so a pattern that matches today's root will silently stop matching the
 * next one.
 *
 * Used to print the exact CA bundle URL, because the bundle is REGIONAL — installing
 * another region's bundle produces a verification failure that reads like a
 * misconfigured certificate rather than the wrong file.
 */
export function rdsRegionFrom(host: string): string | null {
  const match = /^[^.]+\.[^.]+\.([a-z]{2}(?:-[a-z]+)+-\d)\.rds\.amazonaws\.com$/i.exec(
    host.trim(),
  );
  return match ? match[1].toLowerCase() : null;
}

/** The regional CA bundle URL for an RDS host, or null when the host is not RDS. */
export function rdsCaBundleUrl(host: string): string | null {
  const region = rdsRegionFrom(host);
  return region
    ? `https://truststore.pki.rds.amazonaws.com/${region}/${region}-bundle.pem`
    : null;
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

  /*
   * `sslmode=disable` is obeyed in development and OVERRIDDEN in production — not
   * obeyed, and not thrown on.
   *
   * Obeying it in production would send the database password and every customer's
   * financial data across the network in plaintext. Throwing would stop the process from
   * starting, which stops every deployment including the one that would fix the URL.
   *
   * Overriding is strictly better than both: RDS accepts TLS on every connection, so
   * turning it on cannot fail. A configuration value we can safely correct ourselves is
   * not a reason to refuse to boot.
   *
   * Note this does NOT return early. It records the override and falls through to the
   * normal resolution below, so a supplied CA is still honoured and the connection is
   * verified rather than merely encrypted.
   */
  let overrideWarning: string | undefined;

  if (sslModeFrom(url) === "disable") {
    if (!isProduction) {
      return {
        ssl: false,
        reason: "disabled",
        warning: "TLS disabled by sslmode=disable — development only.",
      };
    }
    overrideWarning =
      "sslmode=disable is set in the database URL, which would send the database " +
      "password and all customer data across the network in plaintext. IGNORING it and " +
      "connecting over TLS instead.\n" +
      "      Remove sslmode=disable from the URL, and set rds.force_ssl=1 in the RDS " +
      "parameter group so the server refuses plaintext regardless of the client.";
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
    return {
      ssl: { ca, rejectUnauthorized: true },
      reason: "verified",
      warning: overrideWarning,
    };
  }

  const unverified =
    "TLS is enabled but the server certificate is NOT verified. The connection is " +
    "encrypted against passive capture, not against interception. Set " +
    "DATABASE_CA_CERT (or DATABASE_CA_CERT_PATH) to the AWS RDS CA bundle for your " +
    "region to enable verification.";

  return {
    ssl: { rejectUnauthorized: false },
    reason: "unverified",
    warning: overrideWarning ? `${overrideWarning}\n      ${unverified}` : unverified,
  };
}
