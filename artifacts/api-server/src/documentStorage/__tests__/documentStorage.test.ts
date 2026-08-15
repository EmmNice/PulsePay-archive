import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

import { storageConfig, KYC_KEY_PREFIX } from "../config/StorageConfig.js";
import {
  documentKey,
  resolveStoredKey,
  isLegacyStoredValue,
  StorageService,
  resetStorageProvider,
} from "../StorageService.js";
import { LocalDiskAdapter } from "../adapters/LocalDiskAdapter.js";
import { StorageError } from "../types/IStorageProvider.js";

/**
 * The config getters read process.env on every access and the provider is cached
 * per-process, so every case starts from a known-empty environment with the cache
 * cleared. Without the reset, a case that configured S3 would leak an S3Adapter
 * into the next one.
 */
const TOUCHED = [
  "KYC_S3_BUCKET",
  "DOCUMENTS_S3_BUCKET",
  "AWS_S3_BUCKET",
  "S3_BUCKET",
  "S3_BUCKET_NAME",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "KYC_S3_ACCESS_KEY_ID",
  "KYC_S3_SECRET_ACCESS_KEY",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_SESSION_TOKEN",
  "KYC_S3_KMS_KEY_ID",
  "S3_SSE",
  "KYC_S3_FORCE_PATH_STYLE",
  "AWS_ACCESS_KEY",
  "AWS_SECRET_KEY",
  "AWS_SESSION_TOKEN",
  "KYC_S3_REGION",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "S3_REGION",
  "KYC_S3_ENDPOINT",
  "S3_ENDPOINT",
  "S3_FORCE_PATH_STYLE",
  "KYC_S3_SSE",
  "DOCUMENT_STORAGE",
  "STORAGE_PROVIDER",
  "DOCUMENT_STORAGE_LOCAL_ROOT",
  "AWS_PROFILE",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
];

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const k of TOUCHED) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  resetStorageProvider();
});

afterEach(() => {
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetStorageProvider();
});

function configureS3() {
  process.env.KYC_S3_BUCKET = "pulsepay-kyc";
  process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  resetStorageProvider();
}

describe("documentKey", () => {
  it("puts the customer id in the key so a listing answers 'whose documents are these'", () => {
    const key = documentKey("user_123", "passport.jpg");
    expect(key.startsWith(`${KYC_KEY_PREFIX}/user_123/`)).toBe(true);
    expect(key.endsWith(".jpg")).toBe(true);
  });

  it("never reuses a key for two uploads by the same customer", () => {
    const a = documentKey("user_123", "a.png");
    const b = documentKey("user_123", "a.png");
    expect(a).not.toBe(b);
  });

  it("keeps a hostile filename from shaping the key", () => {
    const key = documentKey("user_1", "../../../etc/passwd.jpg");
    expect(key).toBe(`${KYC_KEY_PREFIX}/user_1/${key.split("/")[2]}`);
    expect(key).not.toContain("..");
    expect(key.split("/")).toHaveLength(3);
  });

  it("refuses to carry an extension the upload filter would not have accepted", () => {
    // multer's fileFilter is the real gate; this is defence in depth for the case
    // where a key is generated from a name that bypassed it.
    expect(documentKey("u", "shell.svg").endsWith(".bin")).toBe(true);
    expect(documentKey("u", "shell.html").endsWith(".bin")).toBe(true);
    expect(documentKey("u", "noextension").endsWith(".bin")).toBe(true);
  });

  it("sanitises a user id that could escape the prefix", () => {
    const key = documentKey("../admin", "x.pdf");
    expect(key.startsWith(`${KYC_KEY_PREFIX}/admin/`)).toBe(true);
    expect(key).not.toContain("..");
  });
});

describe("resolveStoredKey — both generations of kyc_doc_path must keep working", () => {
  it("treats a bare multer filename as the pre-migration shape and prefixes it", () => {
    expect(resolveStoredKey("abc-123.jpg")).toBe(`${KYC_KEY_PREFIX}/abc-123.jpg`);
    expect(isLegacyStoredValue("abc-123.jpg")).toBe(true);
  });

  it("passes a new-style key through untouched", () => {
    const key = `${KYC_KEY_PREFIX}/user_9/uuid.png`;
    expect(resolveStoredKey(key)).toBe(key);
    expect(isLegacyStoredValue(key)).toBe(false);
  });

  it("tolerates the whitespace a hand-edited row can carry", () => {
    expect(resolveStoredKey("  abc.jpg  ")).toBe(`${KYC_KEY_PREFIX}/abc.jpg`);
  });

  it("strips a leading slash rather than producing an empty first key segment", () => {
    expect(resolveStoredKey("/kyc-docs/u/a.jpg")).toBe("kyc-docs/u/a.jpg");
  });
});

describe("storageConfig.provider", () => {
  it("defaults to local disk when nothing is configured", () => {
    expect(storageConfig.provider).toBe("local-disk");
    expect(StorageService.isDurable).toBe(false);
  });

  it("switches to S3 on the bucket alone, without a second variable to discover", () => {
    configureS3();
    expect(storageConfig.provider).toBe("s3");
    expect(StorageService.isDurable).toBe(true);
  });

  it.each([
    ["KYC_S3_BUCKET"],
    ["DOCUMENTS_S3_BUCKET"],
    ["AWS_S3_BUCKET"],
    ["S3_BUCKET"],
    ["S3_BUCKET_NAME"],
  ])("accepts %s as the bucket name", (name) => {
    process.env[name] = "some-bucket";
    process.env.AWS_ACCESS_KEY_ID = "k";
    process.env.AWS_SECRET_ACCESS_KEY = "s";
    expect(storageConfig.s3.bucket).toBe("some-bucket");
    expect(storageConfig.provider).toBe("s3");
  });

  it("honours an explicit request for local disk even when a bucket is set", () => {
    configureS3();
    process.env.DOCUMENT_STORAGE = "local";
    resetStorageProvider();
    expect(storageConfig.provider).toBe("local-disk");
    // and says why, rather than leaving the operator to wonder
    expect(storageConfig.credentialDiagnostics.hint).toMatch(/DOCUMENT_STORAGE/);
    expect(storageConfig.credentialDiagnostics.hint).toMatch(/container filesystem/);
  });

  it("is not durable when a bucket is named but nothing can authenticate", () => {
    process.env.KYC_S3_BUCKET = "pulsepay-kyc";
    expect(storageConfig.s3.configured).toBe(false);
    expect(StorageService.isDurable).toBe(false);
  });

  it("counts an ambient instance role as authentication, since that is the better deployment", () => {
    process.env.KYC_S3_BUCKET = "pulsepay-kyc";
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE = "/var/run/token";
    expect(storageConfig.s3.configured).toBe(true);
    expect(storageConfig.s3.credentialSource).toBe("ambient-role");
  });

  it("trims a pasted trailing space rather than failing on an invisible character", () => {
    process.env.KYC_S3_BUCKET = "pulsepay-kyc ";
    process.env.KYC_S3_REGION = " eu-west-1 ";
    expect(storageConfig.s3.bucket).toBe("pulsepay-kyc");
    expect(storageConfig.s3.region).toBe("eu-west-1");
  });

  it("encrypts at rest by default, because these objects are identity documents", () => {
    configureS3();
    expect(storageConfig.s3.serverSideEncryption).toBe("AES256");
  });

  it("allows encryption to be turned off only by asking for it explicitly", () => {
    configureS3();
    process.env.KYC_S3_SSE = "none";
    expect(storageConfig.s3.serverSideEncryption).toBeUndefined();
  });

  it("assumes path-style addressing when a custom endpoint implies R2 or MinIO", () => {
    configureS3();
    process.env.S3_ENDPOINT = "https://account.r2.cloudflarestorage.com";
    expect(storageConfig.s3.forcePathStyle).toBe(true);
  });
});

describe("credentials are resolved as a matched pair, not field by field", () => {
  it("does NOT marry an S3 key id to an AWS secret — the live AccessDenied", () => {
    /*
     * The exact environment from the live deployment. Resolving each field with
     * its own ?? chain took S3_ACCESS_KEY_ID (found third in the id chain) and
     * AWS_SECRET_ACCESS_KEY (found first in the secret chain) — two halves of two
     * different key pairs. Every request came back AccessDenied while diagnostics
     * reported configured: true with nothing missing.
     */
    process.env.S3_BUCKET = "pulsepay-private-documents-prod";
    process.env.S3_ACCESS_KEY_ID = "s3-key-id";
    process.env.S3_SECRET_ACCESS_KEY = "s3-secret";
    process.env.AWS_SECRET_ACCESS_KEY = "bedrock-secret";
    process.env.AWS_ACCESS_KEY = "bedrock-key-id";

    expect(storageConfig.s3.accessKeyId).toBe("s3-key-id");
    expect(storageConfig.s3.secretAccessKey).toBe("s3-secret");
    expect(storageConfig.s3.credentialScheme).toBe("S3_*");
  });

  it("prefers the most specific scheme over a general one meant for another service", () => {
    process.env.S3_BUCKET = "b";
    process.env.KYC_S3_ACCESS_KEY_ID = "kyc-id";
    process.env.KYC_S3_SECRET_ACCESS_KEY = "kyc-secret";
    process.env.AWS_ACCESS_KEY_ID = "general-id";
    process.env.AWS_SECRET_ACCESS_KEY = "general-secret";
    expect(storageConfig.s3.accessKeyId).toBe("kyc-id");
    expect(storageConfig.s3.secretAccessKey).toBe("kyc-secret");
  });

  it("treats an incomplete scheme as no scheme rather than half-using it", () => {
    process.env.S3_BUCKET = "b";
    process.env.S3_ACCESS_KEY_ID = "s3-id-only";
    process.env.AWS_ACCESS_KEY_ID = "aws-id";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    // S3_* is incomplete, so the complete AWS_* pair is used — both halves of it.
    expect(storageConfig.s3.accessKeyId).toBe("aws-id");
    expect(storageConfig.s3.secretAccessKey).toBe("aws-secret");
    expect(storageConfig.s3.credentialScheme).toBe("AWS_* (standard)");
  });

  it("still accepts the legacy id spelling paired with the standard secret", () => {
    process.env.S3_BUCKET = "b";
    process.env.AWS_ACCESS_KEY = "legacy-id";
    process.env.AWS_SECRET_ACCESS_KEY = "standard-secret";
    expect(storageConfig.s3.credentialScheme).toBe("AWS_* (legacy id)");
    expect(storageConfig.s3.configured).toBe(true);
  });

  it("is unconfigured when no scheme is complete, even with several halves set", () => {
    process.env.S3_BUCKET = "b";
    process.env.S3_ACCESS_KEY_ID = "id";
    process.env.KYC_S3_SECRET_ACCESS_KEY = "secret";
    // An id from one scheme and a secret from another is not a credential.
    expect(storageConfig.s3.configured).toBe(false);
    expect(storageConfig.s3.credentialScheme).toBeNull();
  });

  it("flags two competing key pairs even when the pairing happens to work", () => {
    process.env.S3_BUCKET = "b";
    process.env.S3_ACCESS_KEY_ID = "s3-id";
    process.env.S3_SECRET_ACCESS_KEY = "s3-secret";
    process.env.AWS_ACCESS_KEY = "other-id";
    process.env.AWS_SECRET_ACCESS_KEY = "other-secret";
    const diag = storageConfig.credentialDiagnostics;
    expect(diag.mismatchedPairs).toHaveLength(1);
    expect(diag.mismatchedPairs[0]).toMatch(/S3_ACCESS_KEY_ID/);
    expect(diag.mismatchedPairs[0]).toMatch(/AccessDenied/);
    // and this outranks the legacy-spelling hint, because it actually breaks things
    expect(diag.hint).toMatch(/more than one credential naming scheme/i);
  });

  it("says nothing about mismatches when exactly one scheme is set", () => {
    configureS3();
    expect(storageConfig.credentialDiagnostics.mismatchedPairs).toEqual([]);
  });
});

describe("storageConfig.credentialDiagnostics", () => {
  it("never returns a credential value, only whether the name is present", () => {
    /*
     * Distinctive sentinels rather than the word "secret": variable NAMES contain
     * "secret", and the diagnostics legitimately print names. Asserting on the
     * substring "secret" made this test pass for the wrong reason and then fail
     * the moment a hint mentioned "secrets:".
     */
    process.env.KYC_S3_BUCKET = "pulsepay-kyc";
    process.env.AWS_ACCESS_KEY_ID = "AKIA-SENTINEL-ID-9Z";
    process.env.AWS_SECRET_ACCESS_KEY = "SENTINEL-SECRET-VALUE-7Q";
    const serialised = JSON.stringify(storageConfig.credentialDiagnostics);
    expect(serialised).not.toContain("AKIA-SENTINEL-ID-9Z");
    expect(serialised).not.toContain("SENTINEL-SECRET-VALUE-7Q");
    expect(storageConfig.credentialDiagnostics.present.AWS_ACCESS_KEY_ID).toBe(true);
  });

  it("names the near-miss spelling that actually broke the live deployment", () => {
    process.env.KYC_S3_BUCKET = "b";
    process.env.AWS_ACCESS_KEY = "legacy-name";
    process.env.AWS_SECRET_ACCESS_KEY = "s";
    const diag = storageConfig.credentialDiagnostics;
    expect(diag.legacyNames).toContain(
      "AWS_ACCESS_KEY is set but the standard name is AWS_ACCESS_KEY_ID",
    );
    expect(diag.hint).toMatch(/AWS_ACCESS_KEY_ID/);
    // Accepted despite the wrong name, so the feature is not dead while it is fixed.
    expect(storageConfig.s3.configured).toBe(true);
  });

  it("explains the data loss rather than just reporting local disk", () => {
    const diag = storageConfig.credentialDiagnostics;
    expect(diag.hint).toMatch(/ephemeral/);
    expect(diag.hint).toMatch(/KYC_S3_BUCKET/);
  });

  it("blames the missing key pair, not DOCUMENT_STORAGE, when a bucket has no credentials", () => {
    /*
     * A bucket with no credentials makes `configured` false, which makes the
     * provider fall back to local disk — so the naive "local disk but a bucket
     * exists" branch used to blame DOCUMENT_STORAGE and print
     * "DOCUMENT_STORAGE=undefined forces local disk", sending the operator to
     * delete a variable they had never set.
     */
    process.env.KYC_S3_BUCKET = "b";
    const hint = storageConfig.credentialDiagnostics.hint ?? "";
    expect(hint).toMatch(/no credentials were found/);
    expect(hint).toMatch(/AWS_ACCESS_KEY_ID/);
    expect(hint).not.toMatch(/undefined/);
  });

  it("blames DOCUMENT_STORAGE only when it is genuinely the override in play", () => {
    configureS3();
    process.env.DOCUMENT_STORAGE = "local";
    const hint = storageConfig.credentialDiagnostics.hint ?? "";
    expect(hint).toMatch(/DOCUMENT_STORAGE/);
    expect(hint).not.toMatch(/undefined/);
  });

  it("never prints the string 'undefined' into an operator-facing hint", () => {
    // Every branch interpolates config, and any of them reaching a nullish value
    // produces advice that reads like a bug because it is one.
    const cases: Array<Record<string, string>> = [
      {},
      { KYC_S3_BUCKET: "b" },
      { KYC_S3_BUCKET: "b", AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" },
      { KYC_S3_BUCKET: "b", DOCUMENT_STORAGE: "local" },
      { KYC_S3_BUCKET: "b", AWS_ACCESS_KEY: "k", AWS_SECRET_ACCESS_KEY: "s" },
      { DOCUMENT_STORAGE: "s3" },
    ];
    for (const env of cases) {
      for (const k of TOUCHED) delete process.env[k];
      Object.assign(process.env, env);
      expect(storageConfig.credentialDiagnostics.hint ?? "").not.toMatch(/undefined|null|NaN/);
    }
  });

  it("lists the missing variable names so there is something to act on", () => {
    const missing = storageConfig.credentialDiagnostics.missing;
    expect(missing.some((m) => m.includes("KYC_S3_BUCKET"))).toBe(true);
    expect(missing.some((m) => m.includes("AWS_ACCESS_KEY_ID"))).toBe(true);
  });
});

describe("LocalDiskAdapter", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsepay-docs-"));
    /*
     * Redirect via config, NOT process.chdir().
     *
     * chdir is a no-op inside a vitest worker thread, so the first version of
     * these fixtures wrote real documents into the repository working tree while
     * every assertion passed — reads and writes agreed, they just agreed about
     * the wrong directory.
     */
    process.env.DOCUMENT_STORAGE_LOCAL_ROOT = root;
    resetStorageProvider();
  });

  afterEach(() => {
    delete process.env.DOCUMENT_STORAGE_LOCAL_ROOT;
    fs.rmSync(root, { recursive: true, force: true });
    resetStorageProvider();
  });

  it("round-trips a document", async () => {
    const disk = new LocalDiskAdapter();
    const key = "kyc-docs/user_1/doc.pdf";
    await disk.put({ key, body: Buffer.from("hello"), contentType: "application/pdf" });
    const back = await disk.get(key);
    expect(back?.body.toString()).toBe("hello");
    expect(back?.contentType).toBe("application/pdf");
  });

  it("returns null for a missing object rather than throwing", async () => {
    expect(await new LocalDiskAdapter().get("kyc-docs/nope.jpg")).toBeNull();
  });

  it("does not create its directory until something is actually written", () => {
    // The old import-time mkdirSync ran in every process that touched kyc.ts,
    // including verify-bundle.mjs, and threw on a read-only filesystem.
    expect(fs.readdirSync(root)).toHaveLength(0);
  });

  it("writes underneath the configured root and nowhere else", async () => {
    /*
     * Regression guard for a bug these tests originally HAD rather than caught.
     *
     * The root used to be `process.cwd()/uploads`, redirected in tests with
     * process.chdir() — which is a no-op in a vitest worker thread. Every
     * round-trip assertion passed while the documents were being written into the
     * repository working tree, and the only reason anyone noticed was two stray
     * PDFs showing up in `git status`. Asserting the location, not just the
     * round trip, is what makes that impossible to reintroduce.
     */
    await new LocalDiskAdapter().put({
      key: "kyc-docs/user_7/doc.pdf",
      body: Buffer.from("x"),
      contentType: "application/pdf",
    });
    expect(fs.existsSync(path.join(root, "kyc-docs", "user_7", "doc.pdf"))).toBe(true);
    // and nothing appeared next to the source tree
    expect(fs.existsSync(path.join(process.cwd(), "uploads", "kyc-docs", "user_7"))).toBe(false);
  });

  it("refuses a key that would escape the storage root", async () => {
    await expect(new LocalDiskAdapter().get("../../etc/passwd")).rejects.toThrow(StorageError);
  });

  it("treats deleting an absent object as success, so retries are safe", async () => {
    await expect(new LocalDiskAdapter().delete("kyc-docs/gone.jpg")).resolves.toBeUndefined();
  });
});

describe("StorageService.getDocument — the migration window", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsepay-docs-"));
    /*
     * Redirect via config, NOT process.chdir().
     *
     * chdir is a no-op inside a vitest worker thread, so the first version of
     * these fixtures wrote real documents into the repository working tree while
     * every assertion passed — reads and writes agreed, they just agreed about
     * the wrong directory.
     */
    process.env.DOCUMENT_STORAGE_LOCAL_ROOT = root;
    resetStorageProvider();
  });

  afterEach(() => {
    delete process.env.DOCUMENT_STORAGE_LOCAL_ROOT;
    fs.rmSync(root, { recursive: true, force: true });
    resetStorageProvider();
    vi.restoreAllMocks();
  });

  it("reads a pre-migration document straight off disk when S3 is not configured", async () => {
    const legacyDir = path.join(root, "kyc-docs");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "old-doc.jpg"), "legacy bytes");

    const doc = await StorageService.getDocument("old-doc.jpg");
    expect(doc?.body.toString()).toBe("legacy bytes");
    expect(doc?.contentType).toBe("image/jpeg");
  });

  it("falls back to disk when S3 is active but the object has not been backfilled yet", async () => {
    const legacyDir = path.join(root, "kyc-docs");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "not-yet-migrated.png"), "on the old volume");

    configureS3();
    // Stand in for a bucket that does not have the object yet.
    const { S3Adapter } = await import("../adapters/S3Adapter.js");
    vi.spyOn(S3Adapter.prototype, "get").mockResolvedValue(null);

    const doc = await StorageService.getDocument("not-yet-migrated.png");
    expect(doc?.body.toString()).toBe("on the old volume");
  });

  it("prefers the bucket over disk once the object is there", async () => {
    const legacyDir = path.join(root, "kyc-docs");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "doc.jpg"), "stale disk copy");

    configureS3();
    const { S3Adapter } = await import("../adapters/S3Adapter.js");
    vi.spyOn(S3Adapter.prototype, "get").mockResolvedValue({
      body: Buffer.from("bucket copy"),
      contentType: "image/jpeg",
      size: 11,
    });

    const doc = await StorageService.getDocument("doc.jpg");
    expect(doc?.body.toString()).toBe("bucket copy");
  });

  it("returns null when neither the bucket nor the disk has it", async () => {
    configureS3();
    const { S3Adapter } = await import("../adapters/S3Adapter.js");
    vi.spyOn(S3Adapter.prototype, "get").mockResolvedValue(null);
    expect(await StorageService.getDocument("missing.jpg")).toBeNull();
  });

  it("does NOT swallow a storage outage as a missing document", async () => {
    // A 404 tells an admin the customer never uploaded anything, which is how a
    // valid application gets rejected. An outage has to surface as an error.
    configureS3();
    const { S3Adapter } = await import("../adapters/S3Adapter.js");
    vi.spyOn(S3Adapter.prototype, "get").mockRejectedValue(
      new StorageError("credentials rejected", "ACCESS_DENIED"),
    );
    await expect(StorageService.getDocument("doc.jpg")).rejects.toThrow(StorageError);
  });
});

describe("StorageService.putKycDocument", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsepay-docs-"));
    /*
     * Redirect via config, NOT process.chdir().
     *
     * chdir is a no-op inside a vitest worker thread, so the first version of
     * these fixtures wrote real documents into the repository working tree while
     * every assertion passed — reads and writes agreed, they just agreed about
     * the wrong directory.
     */
    process.env.DOCUMENT_STORAGE_LOCAL_ROOT = root;
    resetStorageProvider();
  });

  afterEach(() => {
    delete process.env.DOCUMENT_STORAGE_LOCAL_ROOT;
    fs.rmSync(root, { recursive: true, force: true });
    resetStorageProvider();
  });

  it("returns the key to persist rather than writing to the database itself", async () => {
    const key = await StorageService.putKycDocument(
      "user_7",
      Buffer.from("doc"),
      "utility-bill.pdf",
    );
    expect(key).toMatch(/^kyc-docs\/user_7\/[0-9a-f-]+\.pdf$/);
    // and the bytes are genuinely retrievable under exactly that key
    expect((await StorageService.getDocument(key))?.body.toString()).toBe("doc");
  });

  it("derives content type from the validated extension, not the browser's claim", async () => {
    const key = await StorageService.putKycDocument(
      "user_7",
      Buffer.from("doc"),
      "bill.pdf",
      "text/html",
    );
    expect((await StorageService.getDocument(key))?.contentType).toBe("application/pdf");
  });
});

describe("StorageService.selfTest", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsepay-docs-"));
    /*
     * Redirect via config, NOT process.chdir().
     *
     * chdir is a no-op inside a vitest worker thread, so the first version of
     * these fixtures wrote real documents into the repository working tree while
     * every assertion passed — reads and writes agreed, they just agreed about
     * the wrong directory.
     */
    process.env.DOCUMENT_STORAGE_LOCAL_ROOT = root;
    resetStorageProvider();
  });

  afterEach(() => {
    delete process.env.DOCUMENT_STORAGE_LOCAL_ROOT;
    fs.rmSync(root, { recursive: true, force: true });
    resetStorageProvider();
    vi.restoreAllMocks();
  });

  it("passes end to end and leaves nothing behind", async () => {
    const result = await StorageService.selfTest();
    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => s.step)).toEqual(["put", "get", "delete"]);
    // the probe object must not survive the test it was created for
    const stray = fs.existsSync(path.join(root, "kyc-docs", "_selftest"))
      ? fs.readdirSync(path.join(root, "kyc-docs", "_selftest"))
      : [];
    expect(stray).toHaveLength(0);
  });

  it("names the step that failed instead of reporting a generic failure", async () => {
    configureS3();
    const { S3Adapter } = await import("../adapters/S3Adapter.js");
    vi.spyOn(S3Adapter.prototype, "put").mockRejectedValue(
      new StorageError("no s3:PutObject in the IAM policy", "ACCESS_DENIED"),
    );
    const result = await StorageService.selfTest();
    expect(result.ok).toBe(false);
    expect(result.steps[0]).toMatchObject({ step: "put", ok: false });
    expect(result.steps[0].error).toMatch(/ACCESS_DENIED/);
  });

  it("catches a bucket that accepts writes but returns something else on read", async () => {
    configureS3();
    const { S3Adapter } = await import("../adapters/S3Adapter.js");
    vi.spyOn(S3Adapter.prototype, "put").mockResolvedValue(undefined);
    vi.spyOn(S3Adapter.prototype, "get").mockResolvedValue(null);
    vi.spyOn(S3Adapter.prototype, "delete").mockResolvedValue(undefined);
    const result = await StorageService.selfTest();
    expect(result.ok).toBe(false);
    expect(result.steps.find((s) => s.step === "get")?.error).toMatch(/read back empty/);
  });
});
