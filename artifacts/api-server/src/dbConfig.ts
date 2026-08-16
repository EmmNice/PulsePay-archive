import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { RDS_CA_BUNDLE } from "./rds-ca-bundle";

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
  /** Which trust anchors were used, when the certificate is verified. For the boot log. */
  caSource?:
    | "DATABASE_CA_CERT"
    | "DATABASE_CA_CERT_PATH"
    | "bundled"
    | "DATABASE_CA_CERT+bundled"
    | "DATABASE_CA_CERT_PATH+bundled";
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

/** The hostname from a connection string, or an empty string when it will not parse. */
export function hostFrom(url: string): string {
  try {
    return new URL(url, "postgres://base").hostname;
  } catch {
    return "";
  }
}

/**
 * Make a pasted certificate usable, or report that it is not.
 *
 * A CA is supplied by pasting a PEM file into an environment variable, and the ways that
 * goes wrong all end at the same place: Node builds no trust anchors from it and rejects
 * the connection with "self-signed certificate in certificate chain". That message names
 * neither the variable nor the mistake, and because the connection then fails on every
 * attempt it takes the whole deployment down rather than merely warning.
 *
 * Three mistakes are worth correcting rather than reporting, because the intent is
 * unambiguous in each case:
 *
 *   - newlines arriving as the two characters \n, which is what many deployment consoles
 *     and .env parsers produce for a multi-line paste. This is the most common one.
 *   - the whole value wrapped in quotes, copied along with the surrounding syntax.
 *   - the file base64-encoded to survive transport, as several secret stores suggest.
 *
 * Anything still lacking a certificate block afterwards is returned as null, so the
 * caller can say so plainly and carry on with a working trust anchor instead of failing.
 * Verified by execution against the live RDS endpoint: a bundle whose newlines are
 * literal \n is rejected with exactly the same error as an unrelated certificate file.
 */
export function normaliseCaPem(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;

  // Copied along with its surrounding quotes.
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }

  // Newlines that survived transport as the two characters \n. Also handles an escaped
  // \r\n, whose trailing \n this same test matches.
  if (!value.includes("\n") && /\\n/.test(value)) {
    value = value.replace(/\\r\\n|\\n/g, "\n").trim();
  }

  // Base64-encoded to avoid dealing with newlines at all.
  if (!value.includes("-----BEGIN") && /^[A-Za-z0-9+/=\s]+$/.test(value)) {
    try {
      const decoded = Buffer.from(value.replace(/\s+/g, ""), "base64").toString("utf8");
      if (decoded.includes("-----BEGIN CERTIFICATE-----")) value = decoded.trim();
    } catch {
      // Fall through to the check below, which reports it as unusable.
    }
  }

  /*
   * Keep only the blocks OpenSSL can actually parse, and let it be the judge rather than a
   * regular expression. Two reasons this matters:
   *
   *   - a truncated paste leaves a BEGIN with no END, or a body that is not valid DER, and
   *     either way contributes no trust anchor while looking convincing.
   *   - the result is concatenated with the bundled authorities for an RDS host, and a
   *     single unparseable block in that string can cost the whole list. Dropping the bad
   *     blocks here is what makes that concatenation safe.
   */
  const blocks =
    value.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  const usable = blocks.filter((block) => {
    try {
      new X509Certificate(block);
      return true;
    } catch {
      return false;
    }
  });

  return usable.length ? usable.join("\n") : null;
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
 *   1. `sslmode=disable` — honoured in development, overridden in production.
 *   2. A CA supplied via `DATABASE_CA_CERT` or `DATABASE_CA_CERT_PATH`, if it actually
 *      contains a certificate — TLS with the server certificate verified against it,
 *      and against nothing else.
 *   3. An RDS hostname — TLS verified against the CA bundle vendored in
 *      `rds-ca-bundle.ts`. This is the normal path and needs no configuration.
 *   4. Anything else — TLS on, certificate not verified, and a warning every boot.
 *
 * WHY THE BUNDLE IS VENDORED. Verification used to depend on an operator pasting a PEM
 * file into an environment variable, because Node's trust store does not include
 * Amazon's private CAs and so verification without one is impossible. That is a bad thing
 * to depend on, and it failed exactly as you would expect: the value arrived with its
 * newlines turned into the two characters \n, Node built no trust anchors from it, and
 * every connection was refused with "self-signed certificate in certificate chain".
 *
 * The consequence was not a warning. Every startup migration failed, the process exited
 * before its healthcheck could answer, the platform kept serving the previous release,
 * and nothing alerted — the deployment simply had no effect. Shipping the authorities
 * removes the human step: a verified connection is now the default, and the environment
 * variable is only for a database that is not RDS.
 *
 * Case 4 remains a warning rather than a failure for the same reason. An unverified
 * connection is encrypted against passive capture and is a far better outcome than a
 * server that will not boot, which takes the fix down with it.
 *
 * Verified by execution against the live RDS endpoint: the vendored bundle handshakes
 * with authorized=true over TLSv1.3, while Node's default store, a bundle with literal
 * \n newlines, and an unrelated certificate are each refused with
 * SELF_SIGNED_CERT_IN_CHAIN — the failure reported from production.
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

  const warnings: string[] = [];
  if (overrideWarning) warnings.push(overrideWarning);
  const join = (): string | undefined =>
    warnings.length ? warnings.join("\n      ") : undefined;

  const inline = env.DATABASE_CA_CERT?.trim();
  const path = env.DATABASE_CA_CERT_PATH?.trim();

  let supplied: string | undefined;
  let suppliedFrom: "DATABASE_CA_CERT" | "DATABASE_CA_CERT_PATH" | undefined;
  if (inline) {
    supplied = inline;
    suppliedFrom = "DATABASE_CA_CERT";
  } else if (path) {
    suppliedFrom = "DATABASE_CA_CERT_PATH";
    try {
      supplied = readFile(path);
    } catch (err) {
      /*
       * Not fatal. An unreadable path is a configuration mistake, and refusing to boot
       * over one stops the deployment that would fix it — while the bundled authorities
       * below can still verify an RDS server perfectly well without it.
       */
      warnings.push(
        `DATABASE_CA_CERT_PATH is set to "${path}" but the file could not be read: ` +
          `${(err as Error).message}\n` +
          "      Ignoring it.",
      );
      supplied = undefined;
    }
  }

  const isRds = rdsRegionFrom(hostFrom(url)) !== null;

  if (supplied !== undefined && suppliedFrom) {
    const ca = normaliseCaPem(supplied);
    if (ca) {
      /*
       * For an RDS host the supplied anchors are trusted IN ADDITION to the bundled Amazon
       * ones, not instead of them.
       *
       * This is not the widening it first looks like. The host is an RDS endpoint, so
       * Amazon's RDS authorities are its legitimate issuers by definition — trusting them
       * for it grants nothing that was not already true. What it removes is the last way
       * this variable can still take a deployment down: a value that is a perfectly valid
       * certificate but the WRONG one. A different region's bundle, a leftover authority
       * from the previous provider, or only the intermediate without its root all parse
       * cleanly, all fail verification, and all did so by refusing every connection and
       * exiting before the healthcheck could answer.
       *
       * For a non-RDS host the supplied anchors are used alone, because the bundled
       * certificates prove nothing about such a server and adding them would be noise
       * rather than a safety net.
       */
      return {
        ssl: {
          ca: isRds ? `${ca}\n${RDS_CA_BUNDLE.trim()}` : ca,
          rejectUnauthorized: true,
        },
        reason: "verified",
        caSource: isRds ? (`${suppliedFrom}+bundled` as const) : suppliedFrom,
        warning: join(),
      };
    }
    warnings.push(
      `${suppliedFrom} is set but contains no usable certificate, so it has been ` +
        "IGNORED.\n" +
        "      It must be the PEM text itself, with real line breaks — a value whose\n" +
        "      newlines arrived as the two characters \\n produces exactly the same\n" +
        '      "self-signed certificate in certificate chain" failure as an empty one.\n' +
        "      You can simply unset it: the RDS authorities are bundled with the server.",
    );
  }

  /*
   * No usable anchor was supplied, so fall back to the authorities bundled with the
   * server. Node does not ship Amazon's private CAs, so this is what makes a verified RDS
   * connection possible without anyone configuring anything — and it is applied only to
   * RDS hostnames, because for any other server these certificates prove nothing.
   */
  if (isRds) {
    return {
      ssl: { ca: RDS_CA_BUNDLE, rejectUnauthorized: true },
      reason: "verified",
      caSource: "bundled",
      warning: join(),
    };
  }

  warnings.push(
    "TLS is enabled but the server certificate is NOT verified. The connection is " +
      "encrypted against passive capture, not against interception. This host is not " +
      "an RDS endpoint, so the bundled Amazon authorities cannot verify it — set " +
      "DATABASE_CA_CERT (or DATABASE_CA_CERT_PATH) to its certificate authority.",
  );

  return {
    ssl: { rejectUnauthorized: false },
    reason: "unverified",
    warning: join(),
  };
}


/**
 * Turn a startup failure into a sentence someone can act on.
 *
 * The boot sequence is fail-closed: if the schema migrations cannot run, the process
 * exits before `/api/health` is registered, so the deploy fails its healthcheck and the
 * platform keeps the previous container. Nothing is down and nothing alerts, which makes
 * the log the only evidence — and the log was the problem. Each migration logs its own
 * failure, so a single root cause produced a dozen lines of consequence with the cause
 * nowhere in them. Reading it took two rounds of guessing during a real outage.
 *
 * PostgreSQL error codes are precise and the remedies are completely different, so they
 * are worth separating explicitly rather than leaving to whoever reads the stack trace:
 *
 *   42P01 / 42703  the schema is absent or partial — a migration problem
 *   3D000          connected to the server, but that database does not exist
 *   28P01 / 28000  credentials
 *   ETIMEDOUT      a firewall between here and the database
 *   ECONNREFUSED   nothing listening on that port
 *   ENOTFOUND      the hostname is wrong
 *
 * Returns null when the error is not one of these, so the caller keeps its normal
 * reporting rather than inventing a diagnosis it cannot support.
 */
export function diagnoseBootFailure(err: unknown): string | null {
  const e = (err ?? {}) as { code?: string; message?: string };
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : "";

  switch (code) {
    case "42P01": // undefined_table
    case "42703": // undefined_column
      return (
        "The database is reachable but its SCHEMA is missing or incomplete — a startup " +
        "migration tried to alter a table or column that is not there.\n" +
        "      This is what an empty or partially restored database looks like.\n\n" +
        "      Load the schema, then redeploy:\n" +
        "        pnpm --filter @workspace/db exec drizzle-kit push\n" +
        "      or restore your dump:\n" +
        '        pg_restore --no-owner --no-privileges -d "$DATABASE_URL" dump.pgdump\n\n' +
        "      Confirm with: pnpm --filter @workspace/api-server db:doctor"
      );

    case "3D000": // invalid_catalog_name
      return (
        "Connected to the server, but the DATABASE named in the URL does not exist.\n" +
        "      After a restore the database is often not the name you expect — a dump\n" +
        "      restored into `pulsepay` is not visible to a URL ending in `/postgres`.\n" +
        "      List them with: psql \"$DATABASE_URL\" -c '\\l'"
      );

    case "28P01": // invalid_password
    case "28000": // invalid_authorization_specification
      return (
        "The database rejected the credentials.\n" +
        "      If the password contains / ? or # it must be percent-encoded in the URL\n" +
        "      (/ → %2F, ? → %3F, # → %23)."
      );

    case "ETIMEDOUT":
      return (
        "The connection timed out, which is a firewall rather than the database.\n" +
        "      For RDS: the security group's INBOUND rule must allow TCP 5432 from\n" +
        "      wherever this is running, and the instance must be publicly accessible\n" +
        "      unless you have a private path to it."
      );

    case "ECONNREFUSED":
      return (
        "The host actively refused the connection — nothing is listening on that port.\n" +
        "      Check the port (RDS defaults to 5432) and that the instance is Available."
      );

    case "ENOTFOUND":
      return (
        "The database hostname does not resolve.\n" +
        "      Copy the endpoint from the RDS console rather than retyping it."
      );

    /*
     * A TLS trust failure, which is the one case here that is about our own configuration
     * rather than the database's. It reads as though the server's certificate is bad; it
     * almost never is. Amazon's RDS authorities are not in Node's default trust store, so
     * anything that leaves us without a usable trust anchor produces this — and until the
     * authorities were vendored, the usual cause was a DATABASE_CA_CERT whose newlines had
     * been turned into the two characters \n somewhere in transit.
     *
     * Deliberately NOT retried without verification. An automatic downgrade would mean
     * anyone able to present a certificate we do not trust could turn verification off
     * simply by failing it, which is precisely the attack verification exists to stop.
     */
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "CERT_HAS_EXPIRED":
      return (
        "TLS failed because the server's certificate could not be VERIFIED, which is\n" +
        "      almost always a missing trust anchor here rather than a bad certificate.\n" +
        "      Check the `ca=` field on the [DB] line above:\n" +
        "        ca=bundled           AWS may have rotated its authorities — refresh with\n" +
        "                             node scripts/update-rds-ca-bundle.mjs\n" +
        "        ca=DATABASE_CA_CERT  that variable is being trusted INSTEAD of the\n" +
        "                             bundled Amazon authorities. For an RDS database you\n" +
        "                             can simply unset it.\n" +
        "      Confirm with: pnpm --filter @workspace/api-server db:doctor"
      );

    default:
      /*
       * pg surfaces its own connection timeout as a plain Error with no code, so it has
       * to be matched on the message. Without this the most likely failure during a
       * provider migration would be the one case with no guidance.
       */
      if (/Connection terminated due to connection timeout/i.test(message)) {
        return (
          "The pool could not establish a connection before timing out, which is a\n" +
          "      firewall rather than the database.\n" +
          "      For RDS: the security group's INBOUND rule must allow TCP 5432 from\n" +
          "      wherever this is running."
        );
      }
      return null;
  }
}
