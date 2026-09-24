import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { RDS_CA_BUNDLE } from "./rds-ca-bundle";

export interface SslResolution {
  ssl: false | { ca?: string; rejectUnauthorized: boolean };
  reason: "disabled" | "verified" | "unverified";
  caSource?:
    | "DATABASE_CA_CERT"
    | "DATABASE_CA_CERT_PATH"
    | "bundled"
    | "DATABASE_CA_CERT+bundled"
    | "DATABASE_CA_CERT_PATH+bundled";
  warning?: string;
}

export interface UrlResolution {
  connectionString: string;
  source: "PRIMARY_DATABASE_URL" | "DATABASE_URL";
  warning?: string;
}

export interface DbEnv {
  PRIMARY_DATABASE_URL?: string;
  DATABASE_URL?: string;
  DATABASE_CA_CERT?: string;
  DATABASE_CA_CERT_PATH?: string;
  NODE_ENV?: string;
}

export function resolveDatabaseUrl(env: DbEnv): UrlResolution {
  const primary = env.PRIMARY_DATABASE_URL?.trim();
  const fallback = env.DATABASE_URL?.trim();

  const connectionString = primary || fallback;
  if (!connectionString) {
    throw new Error(
      "No database configured. Set DATABASE_URL (or PRIMARY_DATABASE_URL) to your " +
        "PostgreSQL connection string.",
    );
  }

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

export const MUST_ENCODE: ReadonlyArray<[string, string, string]> = [
  ["/", "%2F", "slash"],
  ["?", "%3F", "question mark"],
  ["#", "%23", "hash"],
];

export function assertParseableConnectionString(url: string): void {
  try {
    new URL(url, "postgres://base");
    return;
  } catch {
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

export function sslModeFrom(url: string): string | null {
  try {
    return new URL(url).searchParams.get("sslmode");
  } catch {
    return null;
  }
}

export function rdsRegionFrom(host: string): string | null {
  const match = /^[^.]+\.[^.]+\.([a-z]{2}(?:-[a-z]+)+-\d)\.rds\.amazonaws\.com$/i.exec(
    host.trim(),
  );
  return match ? match[1].toLowerCase() : null;
}

export function rdsCaBundleUrl(host: string): string | null {
  const region = rdsRegionFrom(host);
  return region
    ? `https://truststore.pki.rds.amazonaws.com/${region}/${region}-bundle.pem`
    : null;
}

export function hostFrom(url: string): string {
  try {
    return new URL(url, "postgres://base").hostname;
  } catch {
    return "";
  }
}

export function normaliseCaPem(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }

  if (!value.includes("\n") && /\\n/.test(value)) {
    value = value.replace(/\\r\\n|\\n/g, "\n").trim();
  }

  if (!value.includes("-----BEGIN") && /^[A-Za-z0-9+/=\s]+$/.test(value)) {
    try {
      const decoded = Buffer.from(value.replace(/\s+/g, ""), "base64").toString("utf8");
      if (decoded.includes("-----BEGIN CERTIFICATE-----")) value = decoded.trim();
    } catch {
    }
  }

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

export function describeTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
  } catch {
    return "(unparseable connection string)";
  }
}

export function resolveSsl(
  url: string,
  env: DbEnv,
  readFile: (p: string) => string = (p) => readFileSync(p, "utf8"),
): SslResolution {
  const isProduction = env.NODE_ENV === "production";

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

export function diagnoseBootFailure(err: unknown): string | null {
  const e = (err ?? {}) as { code?: string; message?: string };
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : "";

  switch (code) {
    case "42P01":
    case "42703":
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

    case "3D000":
      return (
        "Connected to the server, but the DATABASE named in the URL does not exist.\n" +
        "      After a restore the database is often not the name you expect — a dump\n" +
        "      restored into `pulsepay` is not visible to a URL ending in `/postgres`.\n" +
        "      List them with: psql \"$DATABASE_URL\" -c '\\l'"
      );

    case "28P01":
    case "28000":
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
