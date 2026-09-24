import { describe, it, expect, vi } from "vitest";
import { createHmac } from "crypto";
import fs from "node:fs";
import path from "node:path";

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
    expect(doc.vectors.length).toBeGreaterThanOrEqual(6);
  });

  it("still states hex-decoding as the key derivation", () => {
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
