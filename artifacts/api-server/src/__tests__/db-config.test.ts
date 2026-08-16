import { describe, expect, it } from "vitest";
import {
  describeTarget,
  resolveDatabaseUrl,
  resolveSsl,
  sslModeFrom,
} from "../dbConfig";

/**
 * Database connection configuration.
 *
 * Written when the database moved from Neon to AWS RDS. Two things about that migration
 * are not obvious and both are covered here:
 *
 *   1. **RDS accepts unencrypted connections** unless the `rds.force_ssl` parameter is
 *      set. Neon always terminated TLS, so the code got away with not configuring it.
 *      On RDS the same code means the database password and every customer's financial
 *      data cross the network in plaintext, with nothing reporting it.
 *
 *   2. **Two connection-string variables exist**, and a migration is exactly when they
 *      end up pointing at different databases — the new URL is added and the old one is
 *      left behind.
 *
 * The TLS branches were also verified by execution against a real TLS-enabled
 * PostgreSQL: a correct CA connects (`ssl=true TLSv1.3`), a WRONG CA is refused
 * ("self-signed certificate"), `rejectUnauthorized: false` connects encrypted, `ssl:
 * true` with no CA is refused, and `ssl: false` connects with `ssl=false`. Those results
 * are what the choices below are based on.
 */

const RDS = "postgres://user:pw@db.abc123.eu-west-1.rds.amazonaws.com:5432/pulsepay";

describe("choosing the connection string", () => {
  it("prefers PRIMARY_DATABASE_URL and says so", () => {
    const r = resolveDatabaseUrl({ PRIMARY_DATABASE_URL: RDS, DATABASE_URL: RDS });
    expect(r.connectionString).toBe(RDS);
    expect(r.source).toBe("PRIMARY_DATABASE_URL");
  });

  it("falls back to DATABASE_URL", () => {
    const r = resolveDatabaseUrl({ DATABASE_URL: RDS });
    expect(r.connectionString).toBe(RDS);
    expect(r.source).toBe("DATABASE_URL");
  });

  /*
   * The migration failure mode. Both set, pointing at different databases: the app would
   * read through one connection and anything reading the other variable through the
   * other, which is silent and near-impossible to diagnose from behaviour.
   */
  it("refuses to start when the two variables disagree", () => {
    expect(() =>
      resolveDatabaseUrl({
        PRIMARY_DATABASE_URL: RDS,
        DATABASE_URL: "postgres://user:pw@old-provider.example.com:5432/pulsepay",
      }),
    ).toThrow(/DIFFERENT databases/);
  });

  it("accepts both when they agree, including around whitespace", () => {
    expect(() =>
      resolveDatabaseUrl({ PRIMARY_DATABASE_URL: `  ${RDS}  `, DATABASE_URL: RDS }),
    ).not.toThrow();
  });

  it("refuses to start with no database configured", () => {
    expect(() => resolveDatabaseUrl({})).toThrow(/No database configured/);
    expect(() => resolveDatabaseUrl({ DATABASE_URL: "   " })).toThrow(
      /No database configured/,
    );
  });
});

describe("TLS", () => {
  it("verifies the certificate when a CA is supplied inline", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: "-----BEGIN CERTIFICATE-----\nx" });
    expect(r.reason).toBe("verified");
    expect(r.ssl).toEqual({
      ca: "-----BEGIN CERTIFICATE-----\nx",
      rejectUnauthorized: true,
    });
    expect(r.warning).toBeUndefined();
  });

  it("reads the CA from a path when given one", () => {
    const r = resolveSsl(
      RDS,
      { DATABASE_CA_CERT_PATH: "/etc/rds-ca.pem" },
      () => "CA-FROM-DISK",
    );
    expect(r.reason).toBe("verified");
    expect(r.ssl).toEqual({ ca: "CA-FROM-DISK", rejectUnauthorized: true });
  });

  it("fails loudly when the CA path cannot be read, rather than falling back", () => {
    // Silently degrading to an unverified connection would defeat the point of having
    // configured a CA at all.
    expect(() =>
      resolveSsl(RDS, { DATABASE_CA_CERT_PATH: "/missing.pem" }, () => {
        throw new Error("ENOENT: no such file");
      }),
    ).toThrow(/could not be read/);
  });

  /*
   * No CA: encrypted but unverified, and it must NOT be fatal. Verification cannot be
   * the default without a CA because Node does not trust the RDS CA out of the box, so
   * the connection would be refused — confirmed by execution. Making that fatal would
   * take a running deployment down at the moment of deploy.
   */
  it("still connects without a CA, encrypted but unverified, and warns", () => {
    const r = resolveSsl(RDS, {});
    expect(r.reason).toBe("unverified");
    expect(r.ssl).toEqual({ rejectUnauthorized: false });
    expect(r.warning).toMatch(/NOT verified/);
  });

  it("enables TLS by default, without needing sslmode=require in the URL", () => {
    // RDS accepts TLS on every connection, so defaulting to it cannot fail, and the
    // secure default is the right way round for a system holding money.
    const r = resolveSsl("postgres://user:pw@host:5432/db", {});
    expect(r.ssl).not.toBe(false);
  });

  it("refuses sslmode=disable in production", () => {
    expect(() =>
      resolveSsl(`${RDS}?sslmode=disable`, { NODE_ENV: "production" }),
    ).toThrow(/plaintext/);
  });

  it("allows sslmode=disable outside production, with a warning", () => {
    const r = resolveSsl(`${RDS}?sslmode=disable`, { NODE_ENV: "development" });
    expect(r.ssl).toBe(false);
    expect(r.reason).toBe("disabled");
    expect(r.warning).toMatch(/development only/);
  });

  it("does not treat sslmode=require as a reason to skip verification", () => {
    // require means "encrypt", not "verify". A supplied CA still wins.
    const withCa = resolveSsl(`${RDS}?sslmode=require`, { DATABASE_CA_CERT: "CA" });
    expect(withCa.reason).toBe("verified");
  });
});

describe("reading sslmode", () => {
  it("finds the parameter", () => {
    expect(sslModeFrom(`${RDS}?sslmode=require`)).toBe("require");
    expect(sslModeFrom(`${RDS}?ssl=true&sslmode=disable`)).toBe("disable");
  });

  it("returns null when absent or unparseable", () => {
    expect(sslModeFrom(RDS)).toBeNull();
    expect(sslModeFrom("not a url")).toBeNull();
  });
});

describe("describing the target", () => {
  /*
   * This string goes into the boot log, which is retained and often pasted into support
   * threads, so it must never contain the password.
   */
  it("never includes credentials", () => {
    const described = describeTarget(RDS);
    expect(described).not.toContain("user");
    expect(described).not.toContain("pw");
    expect(described).toBe("db.abc123.eu-west-1.rds.amazonaws.com:5432/pulsepay");
  });

  it("defaults the port and survives an unparseable string", () => {
    expect(describeTarget("postgres://u:p@host/db")).toBe("host:5432/db");
    expect(describeTarget("garbage")).toBe("(unparseable connection string)");
  });
});
