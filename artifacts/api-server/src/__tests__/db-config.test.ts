import { describe, expect, it } from "vitest";
import {
  assertParseableConnectionString,
  describeTarget,
  resolveDatabaseUrl,
  rdsCaBundleUrl,
  rdsRegionFrom,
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
   * Divergence warns; it does NOT refuse to start.
   *
   * The first version of this threw, and that was wrong: a bad environment variable then
   * stopped the process booting, which stops EVERY deployment including the one that
   * would fix the variable. On a platform that keeps the previous container running, the
   * symptom is "the site is up but my deploys do nothing".
   *
   * It is safe to continue because the application now opens exactly one pool from this
   * resolved value — no runtime path reads the other variable, so there is no
   * split-brain to protect against. What remains is that drizzle-kit reads DATABASE_URL
   * directly, so the warning has to name that specific hazard.
   */
  it("warns but still starts when the two variables disagree", () => {
    const r = resolveDatabaseUrl({
      PRIMARY_DATABASE_URL: RDS,
      DATABASE_URL: "postgres://user:pw@old-provider.example.com:5432/pulsepay",
    });
    expect(r.connectionString).toBe(RDS);
    expect(r.source).toBe("PRIMARY_DATABASE_URL");
    expect(r.warning).toMatch(/DIFFERENT databases/);
    expect(r.warning).toMatch(/drizzle-kit reads DATABASE_URL/);
  });

  it("names both hosts in the divergence warning, without credentials", () => {
    const r = resolveDatabaseUrl({
      PRIMARY_DATABASE_URL: RDS,
      DATABASE_URL: "postgres://user:pw@old-provider.example.com:5432/pulsepay",
    });
    expect(r.warning).toContain("db.abc123.eu-west-1.rds.amazonaws.com");
    expect(r.warning).toContain("old-provider.example.com");
    expect(r.warning).not.toContain("pw");
  });

  it("does not warn when they agree", () => {
    expect(resolveDatabaseUrl({ PRIMARY_DATABASE_URL: RDS, DATABASE_URL: RDS }).warning)
      .toBeUndefined();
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

  /*
   * sslmode=disable in production is OVERRIDDEN, not obeyed and not thrown on.
   *
   * Obeying it means plaintext credentials and customer data on the wire. Throwing stops
   * the process booting and so stops every deployment. Overriding is strictly better
   * than both: RDS accepts TLS on every connection so it cannot fail, and the result is
   * encrypted plus a loud message.
   */
  it("overrides sslmode=disable in production instead of obeying or throwing", () => {
    const r = resolveSsl(`${RDS}?sslmode=disable`, { NODE_ENV: "production" });
    expect(r.ssl).not.toBe(false);
    expect(r.reason).toBe("unverified");
    expect(r.warning).toMatch(/IGNORING/);
    expect(r.warning).toMatch(/rds\.force_ssl=1/);
  });

  it("still VERIFIES in production when a CA is supplied alongside sslmode=disable", () => {
    /*
     * The override must not return early, or a deployment that had correctly supplied a
     * CA would be silently downgraded to unverified by a stray sslmode=disable.
     */
    const r = resolveSsl(`${RDS}?sslmode=disable`, {
      NODE_ENV: "production",
      DATABASE_CA_CERT: "CA",
    });
    expect(r.reason).toBe("verified");
    expect(r.ssl).toEqual({ ca: "CA", rejectUnauthorized: true });
    // And it still reports that the URL needs cleaning up.
    expect(r.warning).toMatch(/IGNORING/);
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


describe("an unparseable connection string", () => {
  /*
   * This one caused a real outage that took a while to read.
   *
   * `pg-connection-string` parses with `new URL(str, 'postgres://base')` and throws
   * ERR_INVALID_URL if that fails. The error surfaced from inside an ESM import during
   * startup, and then every database call logged its own "Invalid URL" — the rate
   * limiter's counter table, four migrations, a wallet integrity check — so the log was a
   * wall of consequences with the cause nowhere in it. The deploy failed its healthcheck
   * and the platform kept the previous container: nothing down, nothing alerting.
   *
   * Which characters actually do it was established by running pg's own parser against
   * each candidate, not by reading the URL spec. Only three.
   */
  it.each([
    ["/", "slash"],
    ["?", "question mark"],
    ["#", "hash"],
  ])("throws an explanatory error for %s in the password", (ch) => {
    const url = `postgres://admin:pa${ch}ss@db.eu-west-1.rds.amazonaws.com:5432/pulsepay`;
    expect(() => assertParseableConnectionString(url)).toThrow(/not a parseable URL/);
    // The message must name the offender and its encoding, or it is no better than
    // ERR_INVALID_URL.
    expect(() => assertParseableConnectionString(url)).toThrow(
      new RegExp(encodeURIComponent(ch)),
    );
  });

  it("names AWS as the likely source, because that is the usual cause", () => {
    expect(() =>
      assertParseableConnectionString(
        "postgres://admin:pa/ss@db.eu-west-1.rds.amazonaws.com:5432/pulsepay",
      ),
    ).toThrow(/RDS/);
  });

  /*
   * These all parse and give the correct host, so the check must NOT reject them —
   * a false positive here would block a deployment whose URL was fine.
   */
  it.each(["@", ":", "[", "]", "%", "+", "=", "&", "\\", "|", "^", " "])(
    "accepts %s in the password, which pg parses correctly",
    (ch) => {
      expect(() =>
        assertParseableConnectionString(
          `postgres://admin:pa${ch}ss@db.eu-west-1.rds.amazonaws.com:5432/pulsepay`,
        ),
      ).not.toThrow();
    },
  );

  it("accepts a correctly encoded password", () => {
    expect(() =>
      assertParseableConnectionString(
        "postgres://admin:pa%2Fss@db.eu-west-1.rds.amazonaws.com:5432/pulsepay",
      ),
    ).not.toThrow();
  });

  it("uses the same base as pg, so it cannot disagree with pg", () => {
    // A bare `new URL(str)` and `new URL(str, 'postgres://base')` do not always agree.
    // The check must match whichever the library uses, which is the latter.
    const url = "postgres://admin:pass@db.eu-west-1.rds.amazonaws.com:5432/pulsepay";
    expect(() => assertParseableConnectionString(url)).not.toThrow();
    expect(() => new URL(url, "postgres://base")).not.toThrow();
  });
});


describe("RDS region and CA bundle", () => {
  /*
   * The CA bundle is REGIONAL. Installing another region's file fails verification with
   * an error that reads like a broken certificate rather than the wrong file, which is a
   * genuinely confusing hour to lose — so the exact URL is derived rather than guessed.
   *
   * Read from the hostname, not the certificate: the CN there is free text like
   * "Amazon RDS us-east-1 Root CA RSA2048 G1", and the naming has changed between CA
   * generations, so a pattern matching today's root would silently stop matching the next.
   */
  it("reads the region from an RDS endpoint", () => {
    expect(
      rdsRegionFrom("database-1.cy76aqkiwhc8.us-east-1.rds.amazonaws.com"),
    ).toBe("us-east-1");
    expect(rdsRegionFrom("prod.abc123.eu-west-2.rds.amazonaws.com")).toBe("eu-west-2");
    // Regions with three parts, e.g. ap-southeast-1 and the longer gov/iso names.
    expect(rdsRegionFrom("x.y.ap-southeast-1.rds.amazonaws.com")).toBe("ap-southeast-1");
  });

  it("is case-insensitive and tolerates surrounding whitespace", () => {
    expect(rdsRegionFrom("  DB.HASH.US-EAST-1.RDS.AMAZONAWS.COM  ")).toBe("us-east-1");
  });

  it("returns null for anything that is not an RDS endpoint", () => {
    for (const host of [
      "localhost",
      "db.internal",
      "ec2-1-2-3-4.compute-1.amazonaws.com",
      "my.rds.amazonaws.com.evil.test",
      "",
    ]) {
      expect(rdsRegionFrom(host), host).toBeNull();
    }
  });

  it("builds the regional bundle URL", () => {
    expect(rdsCaBundleUrl("database-1.cy76aqkiwhc8.us-east-1.rds.amazonaws.com")).toBe(
      "https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem",
    );
  });

  it("offers no URL when the host is not RDS", () => {
    expect(rdsCaBundleUrl("localhost")).toBeNull();
  });
});
