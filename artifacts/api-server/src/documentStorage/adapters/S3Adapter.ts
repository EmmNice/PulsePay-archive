import type { IStorageProvider, PutOptions, StoredObject } from "../types/IStorageProvider.js";
import { StorageError } from "../types/IStorageProvider.js";
import { storageConfig } from "../config/StorageConfig.js";
import { recordProviderFailure } from "../../providerDiag.js";


/**
 * S3 (and S3-compatible) document storage.
 *
 * The client is built lazily and cached, NOT at module load. `verify-bundle.mjs`
 * boots the built bundle with no S3 variables set and fails the build on any
 * throw during startup, so a top-level `new S3Client({...})` that validated its
 * region would break every deploy. The same laziness is what lets tests set
 * process.env per case.
 */

type S3ClientLike = {
  send(command: unknown): Promise<any>;
  destroy?: () => void;
};

let cachedClient: S3ClientLike | null = null;
/** The config the cached client was built from, so a change rebuilds it. */
let cachedSignature = "";

interface S3Module {
  S3Client: new (config: Record<string, unknown>) => S3ClientLike;
  PutObjectCommand: new (input: Record<string, unknown>) => unknown;
  GetObjectCommand: new (input: Record<string, unknown>) => unknown;
  HeadObjectCommand: new (input: Record<string, unknown>) => unknown;
  DeleteObjectCommand: new (input: Record<string, unknown>) => unknown;
}

let cachedModule: S3Module | null = null;

/**
 * Import the SDK on first use.
 *
 * `@aws-sdk/*` is in build.mjs's `external` list, so this resolves from
 * node_modules at runtime rather than being inlined. A missing install therefore
 * surfaces here as a clear message rather than as an ERR_MODULE_NOT_FOUND during
 * boot.
 */
async function loadS3(): Promise<S3Module> {
  if (cachedModule) return cachedModule;
  try {
    const mod = (await import("@aws-sdk/client-s3")) as unknown as S3Module;
    cachedModule = mod;
    return mod;
  } catch (err) {
    throw new StorageError(
      "@aws-sdk/client-s3 is not installed, so S3 document storage cannot be used.",
      "NOT_CONFIGURED",
      err,
    );
  }
}

function signature(): string {
  const s3 = storageConfig.s3;
  return [s3.bucket, s3.region, s3.endpoint, s3.forcePathStyle, s3.credentialSource].join("|");
}

async function client(): Promise<S3ClientLike> {
  const sig = signature();
  if (cachedClient && cachedSignature === sig) return cachedClient;

  const { S3Client } = await loadS3();
  const s3 = storageConfig.s3;

  const config: Record<string, unknown> = { region: s3.region };
  if (s3.endpoint) {
    config.endpoint = s3.endpoint;
    config.forcePathStyle = s3.forcePathStyle;
  }
  /*
   * Only pass credentials when they were found explicitly.
   *
   * Passing `credentials: undefined` is not the same as omitting the key for
   * some SDK versions, and omitting it is what activates the default chain —
   * which is the path an instance role needs.
   */
  if (s3.accessKeyId && s3.secretAccessKey) {
    config.credentials = {
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      ...(s3.sessionToken ? { sessionToken: s3.sessionToken } : {}),
    };
  }

  cachedClient?.destroy?.();
  cachedClient = new S3Client(config);
  cachedSignature = sig;
  return cachedClient;
}

/** Test seam — the client is cached per-process. */
export function resetS3Client(): void {
  cachedClient?.destroy?.();
  cachedClient = null;
  cachedSignature = "";
}

/**
 * Map an SDK rejection onto something an operator can act on.
 *
 * The three cases that actually happen on a fresh deployment are a wrong key
 * (AccessDenied / InvalidAccessKeyId), a bucket that does not exist or is in
 * another region (NoSuchBucket / PermanentRedirect), and a missing credential
 * chain. Collapsing them all into "upload failed" is what makes this class of
 * problem take a day to diagnose.
 */
function classify(err: unknown, operation: "putObject" | "getObject" | "headObject" | "deleteObject"): StorageError {
  const anyErr = err as any;
  const name: string = anyErr?.name ?? anyErr?.Code ?? anyErr?.code ?? "";
  const status: number | undefined = anyErr?.$metadata?.httpStatusCode;
  const bucket = storageConfig.s3.bucket ?? "(unset)";

  if (name === "NoSuchBucket") {
    return new StorageError(
      `S3 bucket "${bucket}" does not exist in region ${storageConfig.s3.region}.`,
      "NO_SUCH_BUCKET",
      err,
    );
  }
  if (name === "PermanentRedirect" || status === 301) {
    return new StorageError(
      `S3 bucket "${bucket}" is not in region ${storageConfig.s3.region}. ` +
        "Set KYC_S3_REGION to the bucket's actual region.",
      "NO_SUCH_BUCKET",
      err,
    );
  }
  /*
   * Three different causes, three different fixes.
   *
   * The first version of this mapped AccessDenied, InvalidAccessKeyId,
   * SignatureDoesNotMatch and any 403 onto one sentence about IAM policy. That
   * sent a real diagnosis in the wrong direction: the live failure was
   * SignatureDoesNotMatch caused by a key id and secret coming from two different
   * naming schemes, and the message told the operator to go and edit an IAM policy
   * that was fine. Name the provider's own code and say what it actually means.
   */
  const scheme = storageConfig.s3.credentialScheme ?? "(none)";
  if (name === "SignatureDoesNotMatch") {
    return new StorageError(
      `S3 rejected the request signature (SignatureDoesNotMatch) on "${bucket}". ` +
        `The access key id and secret do not belong to the same key pair — they were resolved ` +
        `from the ${scheme} naming scheme. Check GET /api/admin/diag/storage for competing ` +
        "credential variables, and delete the ones that are not the S3 user's.",
      "ACCESS_DENIED",
      err,
    );
  }
  if (name === "InvalidAccessKeyId") {
    return new StorageError(
      `S3 does not recognise the access key id (InvalidAccessKeyId), resolved from the ` +
        `${scheme} naming scheme. The key has been deleted, or belongs to a different AWS account ` +
        `than bucket "${bucket}".`,
      "ACCESS_DENIED",
      err,
    );
  }
  if (name === "CredentialsProviderError") {
    return new StorageError(
      "No S3 credentials could be resolved at all. Set a complete key pair " +
        "(AWS_ACCESS_KEY_ID with AWS_SECRET_ACCESS_KEY, or the KYC_S3_/S3_ prefixed equivalents) — " +
        "half a pair is not a credential.",
      "ACCESS_DENIED",
      err,
    );
  }
  if (name === "AccessDenied" || status === 403) {
    return new StorageError(
      `S3 authenticated the request but denied ${operation} on "${bucket}" (AccessDenied). ` +
        "The credentials are valid, so this is a permissions problem, not a key problem: grant " +
        "s3:PutObject and s3:GetObject on this bucket to the IAM user. If the bucket policy " +
        "requires aws:kms encryption, also set KYC_S3_SSE=aws:kms with KYC_S3_KMS_KEY_ID.",
      "ACCESS_DENIED",
      err,
    );
  }
  const verb = operation === "getObject" ? "DOWNLOAD_FAILED" : "UPLOAD_FAILED";
  return new StorageError(
    `S3 ${operation} failed: ${anyErr?.message ?? String(err)}`,
    verb as "UPLOAD_FAILED" | "DOWNLOAD_FAILED",
    err,
  );
}

/** Collect a Node/web stream body into a Buffer. */
async function toBuffer(body: unknown): Promise<Buffer> {
  const anyBody = body as any;
  if (!anyBody) return Buffer.alloc(0);
  // The SDK v3 attaches this helper to the response body in Node.
  if (typeof anyBody.transformToByteArray === "function") {
    return Buffer.from(await anyBody.transformToByteArray());
  }
  if (Buffer.isBuffer(anyBody)) return anyBody;
  const chunks: Buffer[] = [];
  for await (const chunk of anyBody as AsyncIterable<Buffer | Uint8Array>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export class S3Adapter implements IStorageProvider {
  readonly name = "s3" as const;

  private requireBucket(): string {
    const bucket = storageConfig.s3.bucket;
    if (!bucket) {
      throw new StorageError(
        "No S3 bucket is configured — set KYC_S3_BUCKET.",
        "NOT_CONFIGURED",
      );
    }
    return bucket;
  }

  async put({ key, body, contentType }: PutOptions): Promise<void> {
    const Bucket = this.requireBucket();
    try {
      const { PutObjectCommand } = await loadS3();
      const s3 = await client();
      const sse = storageConfig.s3.serverSideEncryption;
      await s3.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ...(sse ? { ServerSideEncryption: sse } : {}),
          ...(storageConfig.s3.kmsKeyId ? { SSEKMSKeyId: storageConfig.s3.kmsKeyId } : {}),
        }),
      );
    } catch (err) {
      const mapped = err instanceof StorageError ? err : classify(err, "putObject");
      recordProviderFailure("s3", "putObject", mapped);
      throw mapped;
    }
  }

  async get(key: string): Promise<StoredObject | null> {
    const Bucket = this.requireBucket();
    try {
      const { GetObjectCommand } = await loadS3();
      const s3 = await client();
      const out = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
      const buf = await toBuffer(out?.Body);
      return {
        body: buf,
        contentType: out?.ContentType ?? "application/octet-stream",
        size: typeof out?.ContentLength === "number" ? out.ContentLength : buf.length,
      };
    } catch (err) {
      const anyErr = err as any;
      const name = anyErr?.name ?? anyErr?.Code;
      // A missing object is an expected outcome, not a provider failure, so it
      // must not fill the diagnostics ring with noise.
      if (name === "NoSuchKey" || name === "NotFound" || anyErr?.$metadata?.httpStatusCode === 404) {
        return null;
      }
      const mapped = err instanceof StorageError ? err : classify(err, "getObject");
      recordProviderFailure("s3", "getObject", mapped);
      throw mapped;
    }
  }

  async exists(key: string): Promise<boolean> {
    const Bucket = this.requireBucket();
    try {
      const { HeadObjectCommand } = await loadS3();
      const s3 = await client();
      await s3.send(new HeadObjectCommand({ Bucket, Key: key }));
      return true;
    } catch (err) {
      const anyErr = err as any;
      const name = anyErr?.name ?? anyErr?.Code;
      if (name === "NoSuchKey" || name === "NotFound" || anyErr?.$metadata?.httpStatusCode === 404) {
        return false;
      }
      const mapped = err instanceof StorageError ? err : classify(err, "headObject");
      recordProviderFailure("s3", "headObject", mapped);
      throw mapped;
    }
  }

  async delete(key: string): Promise<void> {
    const Bucket = this.requireBucket();
    try {
      const { DeleteObjectCommand } = await loadS3();
      const s3 = await client();
      await s3.send(new DeleteObjectCommand({ Bucket, Key: key }));
    } catch (err) {
      const mapped = err instanceof StorageError ? err : classify(err, "deleteObject");
      recordProviderFailure("s3", "deleteObject", mapped);
      throw mapped;
    }
  }
}
