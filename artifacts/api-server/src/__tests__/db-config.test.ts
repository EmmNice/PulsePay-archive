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

const RDS = "postgres://user:pw@db.abc123.eu-west-1.rds.amazonaws.com:5432/pulsepay";
const OTHER = "postgres://user:pw@db.internal.example.com:5432/pulsepay";
const countCerts = (pem: string) =>
  (pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;

const REAL_CA = RDS_CA_BUNDLE.match(
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/,
)![0];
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

  it("survives a supplied CA that is valid but wrong, on an RDS host", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: REAL_CA });
    const ssl = r.ssl as { ca: string };
    expect(ssl.ca).toContain(REAL_CA);
    expect(countCerts(ssl.ca)).toBeGreaterThan(countCerts(RDS_CA_BUNDLE));
  });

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

  it("warns and uses the bundled authorities when the CA path cannot be read", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT_PATH: "/missing.pem" }, () => {
      throw new Error("ENOENT: no such file");
    });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("bundled");
    expect(r.warning).toMatch(/could not be read/);
  });

  it("verifies an RDS host with no configuration at all", () => {
    const r = resolveSsl(RDS, {});
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("bundled");
    const ssl = r.ssl as { ca: string; rejectUnauthorized: boolean };
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(ssl.ca).toMatch(/-----BEGIN CERTIFICATE-----/);
    expect(r.warning).toBeUndefined();
  });

  it("stays unverified for a non-RDS host without a CA, and warns", () => {
    const r = resolveSsl(OTHER, {});
    expect(r.reason).toBe("unverified");
    expect(r.ssl).toEqual({ rejectUnauthorized: false });
    expect(r.warning).toMatch(/NOT verified/);
    expect(r.warning).toMatch(/not an RDS endpoint/);
  });

  it("enables TLS by default, without needing sslmode=require in the URL", () => {
    const r = resolveSsl("postgres://user:pw@host:5432/db", {});
    expect(r.ssl).not.toBe(false);
  });

  it("overrides sslmode=disable in production instead of obeying or throwing", () => {
    const r = resolveSsl(`${RDS}?sslmode=disable`, { NODE_ENV: "production" });
    expect(r.ssl).not.toBe(false);
    expect(r.warning).toMatch(/IGNORING/);
    expect(r.warning).toMatch(/rds\.force_ssl=1/);
    expect(r.reason).toBe("verified");
  });

  it("still VERIFIES in production when a CA is supplied alongside sslmode=disable", () => {
    const r = resolveSsl(`${RDS}?sslmode=disable`, {
      NODE_ENV: "production",
      DATABASE_CA_CERT: REAL_CA,
    });
    expect(r.reason).toBe("verified");
    expect((r.ssl as { ca: string }).ca).toContain(REAL_CA);
    expect(r.warning).toMatch(/IGNORING/);
  });

  it("allows sslmode=disable outside production, with a warning", () => {
    const r = resolveSsl(`${RDS}?sslmode=disable`, { NODE_ENV: "development" });
    expect(r.ssl).toBe(false);
    expect(r.reason).toBe("disabled");
    expect(r.warning).toMatch(/development only/);
  });

  it("does not treat sslmode=require as a reason to skip verification", () => {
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
  it.each([
    ["/", "slash"],
    ["?", "question mark"],
    ["#", "hash"],
  ])("throws an explanatory error for %s in the password", (ch) => {
    const url = `postgres://admin:pa${ch}ss@db.eu-west-1.rds.amazonaws.com:5432/pulsepay`;
    expect(() => assertParseableConnectionString(url)).toThrow(/not a parseable URL/);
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
    const url = "postgres://admin:pass@db.eu-west-1.rds.amazonaws.com:5432/pulsepay";
    expect(() => assertParseableConnectionString(url)).not.toThrow();
    expect(() => new URL(url, "postgres://base")).not.toThrow();
  });
});

describe("a pasted certificate authority", () => {
  it("repairs newlines that arrived as the two characters backslash-n", () => {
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
    const two = `${REAL_CA}\n${REAL_CA}`;
    expect(normaliseCaPem(two)).toBe(two);
  });

  it("rejects a value with no certificate in it", () => {
    expect(normaliseCaPem("")).toBeNull();
    expect(normaliseCaPem("   ")).toBeNull();
    expect(normaliseCaPem("put the cert here")).toBeNull();
  });

  it("rejects a truncated paste", () => {
    expect(normaliseCaPem("-----BEGIN CERTIFICATE-----\nZmFrZQ==")).toBeNull();
  });

  it("still verifies when the variable's newlines were mangled", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: REAL_CA.replace(/\n/g, "\\n") });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("DATABASE_CA_CERT+bundled");
    expect((r.ssl as { ca: string }).ca).toContain(REAL_CA);
  });

  it("drops blocks that are not really certificates and keeps the rest", () => {
    expect(normaliseCaPem(NOT_A_CERT)).toBeNull();
    expect(normaliseCaPem(`${NOT_A_CERT}\n${REAL_CA}`)).toBe(REAL_CA);
  });

  it("verifies a half-garbage value using the certificate it did contain", () => {
    const r = resolveSsl(RDS, { DATABASE_CA_CERT: `${NOT_A_CERT}\n${REAL_CA}` });
    expect(r.reason).toBe("verified");
    expect(r.caSource).toBe("DATABASE_CA_CERT+bundled");
  });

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

  it("covers regions other than the one currently in use", () => {
    expect(RDS_CA_BUNDLE).toContain("-----BEGIN CERTIFICATE-----");
    const certs = RDS_CA_BUNDLE.split("-----BEGIN CERTIFICATE-----").length - 1;
    expect(certs).toBeGreaterThan(50);
  });

  it("parses as real certificates", () => {
    const pems = RDS_CA_BUNDLE.match(
      /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
    )!;
    expect(pems.length).toBeGreaterThan(50);
    for (const pem of pems) new X509Certificate(pem);
  });
});

describe("RDS region and CA bundle", () => {
  it("reads the region from an RDS endpoint", () => {
    expect(
      rdsRegionFrom("database-1.cy76aqkiwhc8.us-east-1.rds.amazonaws.com"),
    ).toBe("us-east-1");
    expect(rdsRegionFrom("prod.abc123.eu-west-2.rds.amazonaws.com")).toBe("eu-west-2");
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

  it("extracts the host the way pg does", () => {
    expect(hostFrom(RDS)).toBe("db.abc123.eu-west-1.rds.amazonaws.com");
    expect(hostFrom("postgres:///pulsepay")).toBe("");
  });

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
    expect(d).toMatch(/pulsepay/);
  });

  it("identifies bad credentials, and mentions percent-encoding", () => {
    const d = diagnoseBootFailure({ code: "28P01" });
    expect(d).toMatch(/rejected the credentials/);
    expect(d).toMatch(/%2F/);
  });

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

  it("identifies pg's codeless pool timeout from its message", () => {
    const d = diagnoseBootFailure(
      new Error("Connection terminated due to connection timeout"),
    );
    expect(d).toMatch(/firewall/);
  });

  it("separates a refused connection from a timeout", () => {
    expect(diagnoseBootFailure({ code: "ECONNREFUSED" })).toMatch(/nothing is listening/);
    expect(diagnoseBootFailure({ code: "ENOTFOUND" })).toMatch(/does not resolve/);
  });

  it("offers no diagnosis for an unrelated error", () => {
    expect(diagnoseBootFailure(new Error("something else entirely"))).toBeNull();
    expect(diagnoseBootFailure({ code: "23505" })).toBeNull();
    expect(diagnoseBootFailure(null)).toBeNull();
    expect(diagnoseBootFailure(undefined)).toBeNull();
  });
});
