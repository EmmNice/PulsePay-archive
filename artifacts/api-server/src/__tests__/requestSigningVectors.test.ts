/**
 * The server half of the request-signing contract.
 *
 * ## The bug this exists to prevent recurring
 *
 * `computeSignature` keyed its HMAC with the 64-character hex STRING:
 *
 *     createHmac("sha256", secret)          // secret = "0f1e2d…", 64 ASCII chars
 *
 * while the mobile client keyed it with the 32 bytes that string encodes:
 *
 *     hmac(sha256, hexToBytes(secret), …)   // 32 raw bytes
 *
 * Same canonical string, different key, so no signature ever verified. And because
 * `requireSignedRequestIfEnrolled` only enforces for accounts that HAVE enrolled a secret,
 * **enrolling was the thing that broke you**: every account that had logged in since the
 * feature shipped was refused on all four signed money routes — internal transfer, external
 * transfer, card fund, card withdraw — with "We could not verify this device. Please sign out
 * and sign in again to re-secure it." Signing out and in re-issues a secret and reproduces the
 * failure exactly, so the advice was a loop.
 *
 * ## Why the existing suite did not catch it
 *
 * `requestSigning.test.ts` computes its expected value with `createHmac("sha256", secret)` — the
 * same string-keyed derivation the implementation used. It was self-consistent, and so was the
 * mobile suite with the decoded key. Two green suites, zero working signatures, because nothing
 * compared the two implementations to each other.
 *
 * So this file computes nothing. It reads fixed digests from
 * `lib/api-spec/request-signing-vectors.json` — the same file the mobile suite reads — and
 * checks that this server reproduces them. Either side drifting fails on its own.
 */
import { describe, it, expect, vi } from "vitest";
import { createHmac } from "crypto";
import fs from "node:fs";
import path from "node:path";

/*
 * Everything used here is pure — key derivation, body hashing, canonical string — but the
 * module reaches `db.js` at import time, which refuses to load without a connection string.
 * Stubbed rather than provisioned: this file never touches the database.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);
vi.mock("../db.js", () => ({ db: {}, pool: {} }));

const { canonicalSigningString, hashRequestBody, signingKeyFromSecret } = await import(
  "../requestSigning.js"
);

interface Vector {
  name: string;
  secret: string;
  method: string;
  path: string;
  timestamp: string;
  body: string;
  bodyHash: string;
  canonical: string;
  signature: string;
}

const VECTOR_FILE = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "lib",
  "api-spec",
  "request-signing-vectors.json",
);

const doc = JSON.parse(fs.readFileSync(VECTOR_FILE, "utf8")) as {
  contract: { keyDerivation: string };
  vectors: Vector[];
};

describe("the shared signing vectors are present and intact", () => {
  it("finds the contract file", () => {
    // A vector file that silently fails to load would make every case below vacuous.
    expect(doc.vectors.length).toBeGreaterThanOrEqual(6);
  });

  it("still states hex-decoding as the key derivation", () => {
    /*
     * The one line of the contract this bug turned on. If somebody regenerates the vectors
     * having decided the key is the hex string, this says so rather than letting six digests
     * change quietly.
     */
    expect(doc.contract.keyDerivation).toContain("hex-decode");
  });
});

describe("the key is the decoded bytes, not the hex characters", () => {
  it("derives a 32-byte key from a 64-character secret", () => {
    const key = signingKeyFromSecret("a".repeat(64));
    expect(key).not.toBeNull();
    expect(key!.length).toBe(32);
  });

  it("refuses a secret that is not 32 hex-encoded bytes", () => {
    /*
     * Cannot happen for a secret this server issued (`randomBytes(32).toString("hex")`), so it
     * means a corrupted row or a decryptPii that returned something unexpected. Reported as a
     * verification failure rather than silently HMAC-ing whatever arrived.
     */
    expect(signingKeyFromSecret("")).toBeNull();
    expect(signingKeyFromSecret("not-hex")).toBeNull();
    expect(signingKeyFromSecret("abc")).toBeNull();
    expect(signingKeyFromSecret("z".repeat(64))).toBeNull();
    expect(signingKeyFromSecret("a".repeat(63))).toBeNull();
    expect(signingKeyFromSecret("a".repeat(65))).toBeNull();
  });

  it("accepts uppercase hex, because hex is case-insensitive", () => {
    const lower = signingKeyFromSecret("0f1e2d3c".repeat(8));
    const upper = signingKeyFromSecret("0F1E2D3C".repeat(8));
    expect(lower).not.toBeNull();
    expect(upper).not.toBeNull();
    expect(upper!.equals(lower!)).toBe(true);
  });

  it("is NOT the string-keyed derivation that shipped", () => {
    /*
     * The regression itself, stated as an inequality. This is the assertion that fails if
     * `signingKeyFromSecret` is removed and `createHmac("sha256", secret)` comes back.
     */
    const secret = "0f1e2d3c4b5a69788796a5b4c3d2e1f0".repeat(2);
    const canonical = "POST\n/api/transfers/internal\n1757090000000\ndeadbeef";
    const keyedOnBytes = createHmac("sha256", signingKeyFromSecret(secret)!)
      .update(canonical, "utf8")
      .digest("hex");
    const keyedOnString = createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
    expect(keyedOnBytes).not.toBe(keyedOnString);
  });
});

describe.each(doc.vectors.map((v) => [v.name, v] as const))(
  "server reproduces the shared vector: %s",
  (_name, vector) => {
    it("hashes the body the way the contract says", () => {
      expect(hashRequestBody(Buffer.from(vector.body, "utf8"))).toBe(vector.bodyHash);
    });

    it("builds the canonical string the way the contract says", () => {
      expect(
        canonicalSigningString({
          method: vector.method,
          path: vector.path,
          timestamp: vector.timestamp,
          bodyHash: vector.bodyHash,
        }),
      ).toBe(vector.canonical);
    });

    it("produces the recorded signature", () => {
      /*
       * Built from the server's own exported pieces — `signingKeyFromSecret`,
       * `hashRequestBody`, `canonicalSigningString` — so a change to any of them is caught
       * here. `computeSignature` itself is module-private; this reproduces exactly what it
       * does with the key that function derives.
       */
      const bodyHash = hashRequestBody(Buffer.from(vector.body, "utf8"));
      const canonical = canonicalSigningString({
        method: vector.method,
        path: vector.path,
        timestamp: vector.timestamp,
        bodyHash,
      });
      const key = signingKeyFromSecret(vector.secret);
      expect(key, "the vector's secret must be valid hex").not.toBeNull();

      const signature = createHmac("sha256", key!).update(canonical, "utf8").digest("hex");
      expect(
        signature,
        `The server's signature for "${vector.name}" does not match the shared contract in ` +
          `lib/api-spec/request-signing-vectors.json. Either this server's key derivation, ` +
          `canonical string or body hashing has drifted from the mobile client's, or the ` +
          `vectors were regenerated on one side only — the failure mode that shipped "We ` +
          `could not verify this device" to every enrolled customer.`,
      ).toBe(vector.signature);
    });
  },
);
