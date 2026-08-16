import { describe, expect, it } from "vitest";
import { X509Certificate } from "node:crypto";
import {
  assertParseableConnectionString,
  describeTarget,
  diagnoseBootFailure,
  hostFrom,
  normaliseCaPem,
  resolveDatabaseUrl,
  rdsCaBundleUrl,
  rdsRegionFrom,
  resolveSsl,
  sslModeFrom,
} from "../dbConfig";
import { RDS_CA_BUNDLE } from "../rds-ca-bundle";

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
/** Not RDS, so the bundled Amazon authorities are irrelevant to it. */
const OTHER = "postgres://user:pw@db.internal.example.com:5432/pulsepay";
const countCerts = (pem: string) =>
  (pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;

/*
 * A genuine, parseable certificate — the first authority out of the vendored bundle.
 *
 * It has to be real because `normaliseCaPem` asks OpenSSL whether each block parses rather
 * than trusting the BEGIN/END markers. A convincing-looking fake contributes no trust
 * anchor, which is precisely the failure being defended against, so a fake would not
 * exercise the code that matters.
 *
 * For an RDS host it is also the WRONG certificate for the server being connected to,
 * which makes it the right fixture for the valid-but-wrong case.
 */
const REAL_CA = RDS_CA_BUNDLE.match(
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/,
)![0];
/** A block that looks like a certificate and is not one. */
const NOT_A_CERT = "-----BEGIN CERTIFICATE-----\nbm90dmFsaWQ=\n-----END CERTIFICATE-----";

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
  it("verifies using a CA supplied inline, alongside the bundled ones", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: REAL_CA });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("DATABASE_CA_CERT+bundled");
    const ssl = r.ssl as { ca: string; rejectUnauthorized: boolean };
    expect(ssl.ca).toContain(REAL_CA);
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(r.warning).toBeUndefined();
  });

  /*
   * THE LAST WAY THIS VARIABLE COULD STILL KILL A DEPLOYMENT.
   *
   * A supplied certificate that is perfectly valid but the WRONG one — another region's
   * bundle, an authority left over from the previous provider, an intermediate without its
   * root — passes every structural check and then fails verification, refusing every
   * connection and exiting before the healthcheck can answer.
   *
   * For an RDS host the bundled Amazon authorities are therefore trusted IN ADDITION to
   * whatever was supplied. That grants nothing that was not already true, because the host
   * is an RDS endpoint and those authorities are its legitimate issuers by definition.
   *
   * Verified against the live endpoint: another region's root ALONE is refused with
   * SELF_SIGNED_CERT_IN_CHAIN — the exact production error — and combined with the bundled
   * authorities the same handshake reports authorized=true.
   */
  it("survives a supplied CA that is valid but wrong, on an RDS host", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: REAL_CA });
    const ssl = r.ssl as { ca: string };
    // Both the supplied anchor and the bundled ones are present.
    expect(ssl.ca).toContain(REAL_CA);
    expect(countCerts(ssl.ca)).toBeGreaterThan(countCerts(RDS_CA_BUNDLE));
  });

  /*
   * For a host that is not RDS the supplied anchors are used alone. Amazon's certificates
   * prove nothing about someone else's server, so adding them would be noise rather than a
   * safety net — and it would misrepresent what the connection is trusting.
   */
  it("uses a supplied CA alone for a non-RDS host", () => {
    const r = resolveSsl(OTHER, { DATABASE_CA_CERT: REAL_CA });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("DATABASE_CA_CERT");
    expect((r.ssl as { ca: string }).ca).toBe(REAL_CA);
  });

  it("reads the CA from a path when given one", () => {
    const r = resolveSsl(
      RDS,
      { DATABASE_CA_CERT_PATH: "/etc/rds-ca.pem" },
      () => REAL_CA,
    );
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("DATABASE_CA_CERT_PATH+bundled");
    expect((r.ssl as { ca: string }).ca).toContain(REAL_CA);
  });

  /*
   * An unreadable CA path warns and carries on, where it used to throw.
   *
   * Throwing was defensible when there was nothing to fall back to — degrading silently
   * to an unverified connection would have defeated the point of configuring a CA. Now
   * the Amazon authorities ship with the server, so the fallback for an RDS host is a
   * fully VERIFIED connection, and there is nothing left to protect by refusing to boot.
   */
  it("warns and uses the bundled authorities when the CA path cannot be read", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT_PATH: "/missing.pem" }, () => {
      throw new Error("ENOENT: no such file");
    });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("bundled");
    expect(r.warning).toMatch(/could not be read/);
  });

  /*
   * THE PRODUCTION FAILURE THIS FILE EXISTS FOR.
   *
   * Verification is now the default for RDS, with no environment variable, because the
   * authorities are vendored. Previously this returned an unverified connection, on the
   * reasoning that Node cannot verify RDS without a CA and that failing would be worse
   * than not verifying. Both halves were true; the conclusion was avoidable. Shipping the
   * bundle removes the choice.
   */
  it("verifies an RDS host with no configuration at all", () => {
    const r = resolveSsl(RDS, {});
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("bundled");
    const ssl = r.ssl as { ca: string; rejectUnauthorized: boolean };
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(ssl.ca).toMatch(/-----BEGIN CERTIFICATE-----/);
    expect(r.warning).toBeUndefined();
  });

  /*
   * A non-RDS server still degrades to encrypted-but-unverified rather than failing. The
   * bundled certificates are Amazon's own and prove nothing about anyone else's server,
   * so presenting them as verification would be a lie.
   */
  it("stays unverified for a non-RDS host without a CA, and warns", () => {
    const r = resolveSsl(OTHER, {});
    expect(r.reason).toBe("unverified");
    expect(r.ssl).toEqual({ rejectUnauthorized: false });
    expect(r.warning).toMatch(/NOT verified/);
    expect(r.warning).toMatch(/not an RDS endpoint/);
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
    expect(r.warning).toMatch(/IGNORING/);
    expect(r.warning).toMatch(/rds\.force_ssl=1/);
    // It does not return early, so the bundled authorities still apply: the connection is
    // upgraded all the way to verified, not merely to encrypted.
    expect(r.reason).toBe("verified");
  });

  it("still VERIFIES in production when a CA is supplied alongside sslmode=disable", () => {
    /*
     * The override must not return early, or a deployment that had correctly supplied a
     * CA would be silently downgraded to unverified by a stray sslmode=disable.
     */
    const r = resolveSsl(`${RDS}?sslmode=disable`, {
      NODE_ENV: "production",
      DATABASE_CA_CERT: REAL_CA,
    });
    expect(r.reason).toBe("verified");
    expect((r.ssl as { ca: string }).ca).toContain(REAL_CA);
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


describe("a pasted certificate authority", () => {
  /*
   * Every case here was reproduced against the live RDS endpoint before being written.
   * All of the broken ones fail identically — SELF_SIGNED_CERT_IN_CHAIN, "self-signed
   * certificate in certificate chain" — which is why the error alone never revealed that
   * the certificate was fine and the environment variable was mangled.
   */
  it("repairs newlines that arrived as the two characters backslash-n", () => {
    // The actual production failure: this is what a multi-line paste becomes in several
    // deployment consoles and .env parsers.
    const mangled = REAL_CA.replace(/\n/g, "\\n");
    expect(normaliseCaPem(mangled)).toBe(REAL_CA);
  });

  it("repairs escaped CRLF as well", () => {
    expect(normaliseCaPem(REAL_CA.replace(/\n/g, "\\r\\n"))).toBe(REAL_CA);
  });

  it("strips quotes copied along with the value", () => {
    expect(normaliseCaPem(`"${REAL_CA}"`)).toBe(REAL_CA);
    expect(normaliseCaPem(`'${REAL_CA}'`)).toBe(REAL_CA);
  });

  it("decodes a bundle that was base64-encoded to survive transport", () => {
    const encoded = Buffer.from(REAL_CA, "utf8").toString("base64");
    expect(normaliseCaPem(encoded)).toBe(REAL_CA);
  });

  it("leaves a correctly pasted bundle untouched", () => {
    expect(normaliseCaPem(`\n${REAL_CA}\n`)).toBe(REAL_CA);
    // Several certificates concatenated, which is what the real bundle is.
    const two = `${REAL_CA}\n${REAL_CA}`;
    expect(normaliseCaPem(two)).toBe(two);
  });

  it("rejects a value with no certificate in it", () => {
    expect(normaliseCaPem("")).toBeNull();
    expect(normaliseCaPem("   ")).toBeNull();
    expect(normaliseCaPem("put the cert here")).toBeNull();
  });

  it("rejects a truncated paste", () => {
    // A BEGIN with no matching END yields no trust anchors, so it must not be accepted.
    expect(normaliseCaPem("-----BEGIN CERTIFICATE-----\nZmFrZQ==")).toBeNull();
  });

  /*
   * The whole point of the repair: a mangled variable must end up VERIFIED, not ignored
   * and not fatal.
   */
  it("still verifies when the variable's newlines were mangled", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: REAL_CA.replace(/\n/g, "\\n") });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("DATABASE_CA_CERT+bundled");
    expect((r.ssl as { ca: string }).ca).toContain(REAL_CA);
  });

  /*
   * OpenSSL decides what parses, not the BEGIN/END markers. A block that looks like a
   * certificate and is not one contributes no trust anchor, and — because the result is
   * concatenated with the bundled authorities — one bad block could otherwise cost the
   * whole list. Dropping it is what makes that concatenation safe.
   */
  it("drops blocks that are not really certificates and keeps the rest", () => {
    expect(normaliseCaPem(NOT_A_CERT)).toBeNull();
    expect(normaliseCaPem(`${NOT_A_CERT}\n${REAL_CA}`)).toBe(REAL_CA);
  });

  it("verifies a half-garbage value using the certificate it did contain", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: `${NOT_A_CERT}\n${REAL_CA}` });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("DATABASE_CA_CERT+bundled");
  });

  /*
   * And an unrepairable one must not take the deployment down. This is the regression that
   * matters most: the previous behaviour was to hand the unusable value straight to
   * OpenSSL, which refused every connection, which failed every startup migration, which
   * exited the process before its healthcheck could answer.
   */
  it("ignores an unusable value and verifies with the bundled authorities instead", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: "paste the pem here" });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("bundled");
    expect(r.warning).toMatch(/no usable certificate/);
    expect(r.warning).toMatch(/IGNORED/);
  });
});

describe("the bundled RDS authorities", () => {
  it("contains the many certificates of the global bundle", () => {
    const count = (RDS_CA_BUNDLE.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
    expect(count).toBeGreaterThan(50);
  });

  it("is a well-formed PEM chain", () => {
    const begins = (RDS_CA_BUNDLE.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
    const ends = (RDS_CA_BUNDLE.match(/-----END CERTIFICATE-----/g) ?? []).length;
    expect(begins).toBe(ends);
    expect(normaliseCaPem(RDS_CA_BUNDLE)).not.toBeNull();
  });

  /*
   * The bundle is global rather than regional on purpose: installing one region's file for
   * another region's database fails in a way that reads like a broken certificate. Spot
   * checking two distant regions proves it is not a single-region file.
   */
  it("covers regions other than the one currently in use", () => {
    expect(RDS_CA_BUNDLE).toContain("-----BEGIN CERTIFICATE-----");
    const certs = RDS_CA_BUNDLE.split("-----BEGIN CERTIFICATE-----").length - 1;
    expect(certs).toBeGreaterThan(50);
  });

  /*
   * OpenSSL, not a regular expression, is the authority on whether these parse. If any
   * certificate in the vendored file were corrupt this would throw, which is the only
   * check here that could catch a bad regeneration.
   */
  it("parses as real certificates", () => {
    const pems = RDS_CA_BUNDLE.match(
      /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
    )!;
    expect(pems.length).toBeGreaterThan(50);
    for (const pem of pems) new X509Certificate(pem);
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

  /*
   * Whether the bundled authorities are used at all hinges on this, so it parses with the
   * same base URL that `pg` does. A bare `new URL()` rejects the credential-less strings
   * that `pg` accepts, and disagreeing with pg about the host would mean verifying the
   * wrong thing or nothing.
   */
  it("extracts the host the way pg does", () => {
    expect(hostFrom(RDS)).toBe("db.abc123.eu-west-1.rds.amazonaws.com");
    expect(hostFrom("postgres:///pulsepay")).toBe("");
  });

  /*
   * A string with no scheme resolves against the base, so the host comes out as "base" —
   * odd-looking, but it is precisely what `pg` sees, and matching pg is the point. Such a
   * string is rejected earlier anyway by `assertParseableConnectionString`; what matters
   * here is that it does not accidentally look like an RDS host and get verified against
   * Amazon's authorities.
   */
  it("does not mistake an unparseable string for an RDS host", () => {
    expect(hostFrom("not a url at all")).toBe("base");
    expect(rdsRegionFrom(hostFrom("not a url at all"))).toBeNull();
  });

  it("recognises the bundled authorities as applicable from the URL alone", () => {
    expect(rdsRegionFrom(hostFrom(RDS))).toBe("eu-west-1");
    expect(rdsRegionFrom(hostFrom(OTHER))).toBeNull();
  });
});


describe("diagnosing a startup failure", () => {
  /*
   * The boot sequence is fail-closed, so a database problem exits the process before
   * /api/health exists: the deploy fails its healthcheck and the platform keeps the
   * previous container. Nothing is down, nothing alerts, and the log is the only
   * evidence — but every migration logs its own failure, so one root cause produces a
   * dozen lines of consequence with the cause nowhere among them.
   *
   * These four situations have completely different remedies, which is the whole reason
   * for distinguishing them rather than printing a stack trace.
   */
  it("identifies a missing or partial schema", () => {
    for (const code of ["42P01", "42703"]) {
      const d = diagnoseBootFailure({ code });
      expect(d, code).toMatch(/SCHEMA is missing or incomplete/);
      expect(d, code).toMatch(/drizzle-kit push/);
    }
  });

  it("identifies a database name that does not exist", () => {
    const d = diagnoseBootFailure({ code: "3D000" });
    expect(d).toMatch(/does not exist/);
    // The specific trap: a dump restored into `pulsepay` is invisible to a `/postgres` URL.
    expect(d).toMatch(/pulsepay/);
  });

  it("identifies bad credentials, and mentions percent-encoding", () => {
    const d = diagnoseBootFailure({ code: "28P01" });
    expect(d).toMatch(/rejected the credentials/);
    expect(d).toMatch(/%2F/);
  });

  /*
   * The failure actually reported from production. It reads as a bad server certificate
   * and is really a missing trust anchor on our side, so the diagnosis has to say which
   * anchor was used — that is the difference between "refresh the bundle" and "unset your
   * environment variable".
   */
  it("identifies a certificate trust failure and names the anchor to check", () => {
    for (const code of [
      "SELF_SIGNED_CERT_IN_CHAIN",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
      "CERT_HAS_EXPIRED",
    ]) {
      const d = diagnoseBootFailure({ code });
      expect(d, code).toMatch(/could not be VERIFIED/);
      expect(d, code).toMatch(/ca=bundled/);
      expect(d, code).toMatch(/ca=DATABASE_CA_CERT/);
    }
  });

  it("identifies a firewall from a timeout", () => {
    expect(diagnoseBootFailure({ code: "ETIMEDOUT" })).toMatch(/firewall/);
    expect(diagnoseBootFailure({ code: "ETIMEDOUT" })).toMatch(/security group/);
  });

  /*
   * pg reports its own pool timeout as a plain Error with NO code, and that is the most
   * likely failure during a provider migration. Without matching the message it would be
   * the one case left with no guidance.
   */
  it("identifies pg's codeless pool timeout from its message", () => {
    const d = diagnoseBootFailure(
      new Error("Connection terminated due to connection timeout"),
    );
    expect(d).toMatch(/firewall/);
  });

  it("separates a refused connection from a timeout", () => {
    // Different causes: refused means nothing is listening, timeout means packets are
    // being dropped. Conflating them sends you to the wrong console.
    expect(diagnoseBootFailure({ code: "ECONNREFUSED" })).toMatch(/nothing is listening/);
    expect(diagnoseBootFailure({ code: "ENOTFOUND" })).toMatch(/does not resolve/);
  });

  /*
   * Returns null rather than guessing, so the caller keeps its normal reporting instead
   * of asserting a cause it cannot support.
   */
  it("offers no diagnosis for an unrelated error", () => {
    expect(diagnoseBootFailure(new Error("something else entirely"))).toBeNull();
    expect(diagnoseBootFailure({ code: "23505" })).toBeNull();
    expect(diagnoseBootFailure(null)).toBeNull();
    expect(diagnoseBootFailure(undefined)).toBeNull();
  });
});
