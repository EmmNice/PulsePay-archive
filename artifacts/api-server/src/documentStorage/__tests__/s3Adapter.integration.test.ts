import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "http";
import type { AddressInfo } from "net";

import { S3Adapter, resetS3Client } from "../adapters/S3Adapter.js";
import { StorageError } from "../types/IStorageProvider.js";
import { resetProviderFailures, recentProviderFailures } from "../../providerDiag.js";

interface Stored {
  body: Buffer;
  contentType: string;
  sse?: string;
}

const objects = new Map<string, Stored>();
let forceError: { status: number; code: string } | null = null;
const seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];

let server: http.Server;
let endpoint: string;

function s3Error(res: http.ServerResponse, status: number, code: string, message: string) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
  res.writeHead(status, { "Content-Type": "application/xml", "x-amz-request-id": "stub" });
  res.end(xml);
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });

    if (forceError) {
      const { status, code } = forceError;
      forceError = null;
      return s3Error(res, status, code, `stubbed ${code}`);
    }

    const [, bucket, ...keyParts] = (req.url ?? "").split("?")[0].split("/");
    const key = keyParts.join("/");

    if (bucket !== "test-bucket") {
      return s3Error(res, 404, "NoSuchBucket", "The specified bucket does not exist");
    }

    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        objects.set(key, {
          body: Buffer.concat(chunks),
          contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
          sse: req.headers["x-amz-server-side-encryption"] as string | undefined,
        });
        res.writeHead(200, { ETag: '"stub"' });
        res.end();
      });
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      const found = objects.get(key);
      if (!found) return s3Error(res, 404, "NoSuchKey", "The specified key does not exist.");
      res.writeHead(200, {
        "Content-Type": found.contentType,
        "Content-Length": String(found.body.length),
      });
      return req.method === "HEAD" ? res.end() : res.end(found.body);
    }

    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      return res.end();
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  objects.clear();
  seen.length = 0;
  forceError = null;
  resetProviderFailures();

  process.env.KYC_S3_BUCKET = "test-bucket";
  process.env.KYC_S3_REGION = "us-east-1";
  process.env.KYC_S3_ENDPOINT = endpoint;
  process.env.S3_FORCE_PATH_STYLE = "true";
  process.env.AWS_ACCESS_KEY_ID = "AKIASTUBSTUBSTUB";
  process.env.AWS_SECRET_ACCESS_KEY = "stub-secret-key";
  resetS3Client();
});

afterEach(() => {
  for (const k of [
    "KYC_S3_BUCKET",
    "KYC_S3_REGION",
    "KYC_S3_ENDPOINT",
    "S3_FORCE_PATH_STYLE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "KYC_S3_SSE",
  ]) {
    delete process.env[k];
  }
  resetS3Client();
});

describe("S3Adapter against a real S3 wire protocol", () => {
  it("round-trips a document through the actual SDK", async () => {
    const s3 = new S3Adapter();
    const body = Buffer.from("a customer's utility bill");
    await s3.put({ key: "kyc-docs/user_1/doc.pdf", body, contentType: "application/pdf" });

    const back = await s3.get("kyc-docs/user_1/doc.pdf");
    expect(back?.body.equals(body)).toBe(true);
    expect(back?.contentType).toBe("application/pdf");
    expect(back?.size).toBe(body.length);
  });

  it("actually signs the request — credentials reach the signer", async () => {
    await new S3Adapter().put({
      key: "kyc-docs/u/a.jpg",
      body: Buffer.from("x"),
      contentType: "image/jpeg",
    });
    const put = seen.find((r) => r.method === "PUT");
    expect(String(put?.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIASTUBSTUBSTUB/);
  });

  it("encrypts at rest by default", async () => {
    await new S3Adapter().put({
      key: "kyc-docs/u/a.jpg",
      body: Buffer.from("x"),
      contentType: "image/jpeg",
    });
    expect(objects.get("kyc-docs/u/a.jpg")?.sse).toBe("AES256");
  });

  it("honours path-style addressing so the bucket is not put in the hostname", async () => {
    await new S3Adapter().put({
      key: "kyc-docs/u/a.jpg",
      body: Buffer.from("x"),
      contentType: "image/jpeg",
    });
    const url = seen.find((r) => r.method === "PUT")?.url ?? "";
    expect(url.split("?")[0]).toBe("/test-bucket/kyc-docs/u/a.jpg");
  });

  it("preserves the full key including slashes, rather than flattening it", async () => {
    const s3 = new S3Adapter();
    await s3.put({ key: "kyc-docs/user_a/same.jpg", body: Buffer.from("A"), contentType: "image/jpeg" });
    await s3.put({ key: "kyc-docs/user_b/same.jpg", body: Buffer.from("B"), contentType: "image/jpeg" });
    expect((await s3.get("kyc-docs/user_a/same.jpg"))?.body.toString()).toBe("A");
    expect((await s3.get("kyc-docs/user_b/same.jpg"))?.body.toString()).toBe("B");
  });

  it("returns null for a missing object instead of throwing", async () => {
    expect(await new S3Adapter().get("kyc-docs/absent.jpg")).toBeNull();
  });

  it("does not record a missing object as a provider failure", async () => {
    await new S3Adapter().get("kyc-docs/absent.jpg");
    expect(recentProviderFailures()).toHaveLength(0);
  });

  it("blames the key pair, not IAM, when the signature does not match", async () => {
    forceError = { status: 403, code: "SignatureDoesNotMatch" };
    const err = await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err.code).toBe("ACCESS_DENIED");
    expect(err.message).toMatch(/do not belong to the same key pair/);
    expect(err.message).not.toMatch(/s3:PutObject/);
  });

  it("blames IAM, not the key pair, on a genuine AccessDenied", async () => {
    forceError = { status: 403, code: "AccessDenied" };
    const err = await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch((e) => e);
    expect(err.message).toMatch(/permissions problem, not a key problem/);
    expect(err.message).toMatch(/s3:PutObject/);
  });

  it("says the key is unknown or from another account on InvalidAccessKeyId", async () => {
    forceError = { status: 403, code: "InvalidAccessKeyId" };
    const err = await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch((e) => e);
    expect(err.message).toMatch(/different AWS account/);
  });

  it("names the resolved credential scheme, so a wrong pair is traceable", async () => {
    forceError = { status: 403, code: "SignatureDoesNotMatch" };
    const err = await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch((e) => e);
    expect(err.message).toMatch(/AWS_\* \(standard\)/);
  });

  it("names the region when the bucket is somewhere else", async () => {
    forceError = { status: 301, code: "PermanentRedirect" };
    const err = await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch((e) => e);
    expect(err.code).toBe("NO_SUCH_BUCKET");
    expect(err.message).toMatch(/KYC_S3_REGION/);
  });

  it("reports a non-existent bucket by name", async () => {
    process.env.KYC_S3_BUCKET = "wrong-bucket";
    resetS3Client();
    const err = await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch((e) => e);
    expect(err.code).toBe("NO_SUCH_BUCKET");
    expect(err.message).toMatch(/wrong-bucket/);
  });

  it("records a real failure in the diagnostics ring, scrubbed", async () => {
    forceError = { status: 403, code: "AccessDenied" };
    await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch(() => {});
    const failures = recentProviderFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ provider: "s3", operation: "putObject" });
    expect(JSON.stringify(failures[0])).not.toContain("stub-secret-key");
  });

  it("exists() distinguishes present from absent without downloading", async () => {
    const s3 = new S3Adapter();
    await s3.put({ key: "kyc-docs/u/a.jpg", body: Buffer.from("x"), contentType: "image/jpeg" });
    expect(await s3.exists("kyc-docs/u/a.jpg")).toBe(true);
    expect(await s3.exists("kyc-docs/u/nope.jpg")).toBe(false);
    expect(seen.filter((r) => r.method === "HEAD")).toHaveLength(2);
  });

  it("delete() removes the object", async () => {
    const s3 = new S3Adapter();
    await s3.put({ key: "kyc-docs/u/a.jpg", body: Buffer.from("x"), contentType: "image/jpeg" });
    await s3.delete("kyc-docs/u/a.jpg");
    expect(await s3.get("kyc-docs/u/a.jpg")).toBeNull();
  });

  it("refuses to operate at all with no bucket, rather than guessing one", async () => {
    delete process.env.KYC_S3_BUCKET;
    resetS3Client();
    const err = await new S3Adapter()
      .put({ key: "k.jpg", body: Buffer.from("x"), contentType: "image/jpeg" })
      .catch((e) => e);
    expect(err.code).toBe("NOT_CONFIGURED");
    expect(err.message).toMatch(/KYC_S3_BUCKET/);
  });

  it("rebuilds its client when the bucket changes, instead of serving a stale one", async () => {
    const s3 = new S3Adapter();
    await s3.put({ key: "a.jpg", body: Buffer.from("first"), contentType: "image/jpeg" });
    process.env.KYC_S3_BUCKET = "wrong-bucket";
    const err = await s3.put({ key: "b.jpg", body: Buffer.from("x"), contentType: "image/jpeg" }).catch((e) => e);
    expect(err.code).toBe("NO_SUCH_BUCKET");
  });

  it("survives a 5 MB document — the configured upload ceiling", async () => {
    const s3 = new S3Adapter();
    const big = Buffer.alloc(5 * 1024 * 1024, 7);
    await s3.put({ key: "kyc-docs/u/big.pdf", body: big, contentType: "application/pdf" });
    const back = await s3.get("kyc-docs/u/big.pdf");
    expect(back?.body.length).toBe(big.length);
    expect(back?.body.equals(big)).toBe(true);
  });
});
