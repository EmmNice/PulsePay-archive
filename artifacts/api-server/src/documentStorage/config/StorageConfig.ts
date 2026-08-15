/**
 * Document storage configuration, read from the environment on every access.
 *
 * Getters rather than captured constants, matching ai/config/AIConfig and
 * payment/config/PaymentConfig: tests change process.env between cases, and a
 * module-load snapshot silently ignores them.
 */

import path from "path";

export type StorageProviderName = "s3" | "local-disk";

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  // Railway values are pasted by hand, and a trailing space in a bucket name or
  // region produces an opaque `NoSuchBucket` rather than anything diagnosable.
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * The key prefix all identity documents live under.
 *
 * Fixed rather than configurable: it is the thing an S3 lifecycle rule and an
 * IAM policy are both written against, and a deployment that changed it would
 * silently fall outside both.
 */
export const KYC_KEY_PREFIX = "kyc-docs";

interface StorageConfigShape {
  readonly provider: StorageProviderName;
  readonly explicitProvider: string | undefined;
  readonly localRoot: string;
  readonly s3: {
    readonly bucket: string | undefined;
    readonly region: string;
    readonly endpoint: string | undefined;
    readonly forcePathStyle: boolean;
    readonly accessKeyId: string | undefined;
    readonly secretAccessKey: string | undefined;
    readonly sessionToken: string | undefined;
    readonly serverSideEncryption: string | undefined;
    readonly kmsKeyId: string | undefined;
    readonly configured: boolean;
    readonly credentialSource: "explicit-keys" | "ambient-role" | "none";
  };
  readonly credentialDiagnostics: {
    present: Record<string, boolean>;
    resolved: {
      provider: StorageProviderName;
      bucket: string | null;
      region: string;
      endpoint: string | null;
      credentialSource: string;
      configured: boolean;
    };
    missing: string[];
    legacyNames: string[];
    hint: string | null;
  };
}

export const storageConfig: StorageConfigShape = {
  /**
   * Which provider is active.
   *
   * Defaults to S3 as soon as a bucket is configured, so an operator who sets
   * the bucket does not also have to discover a second switch. Falls back to
   * local disk otherwise — which is correct for local development and is a
   * silent data-loss bug in production, so `readiness` and
   * `computeSecurityConfig` both report it and startup-validation warns.
   *
   * `DOCUMENT_STORAGE=local` is honoured even when a bucket is set, because
   * "point this deployment at the disk deliberately" is a legitimate thing to
   * ask for and a silent override would be worse.
   */
  get provider(): StorageProviderName {
    const explicit = env("DOCUMENT_STORAGE")?.toLowerCase() ?? env("STORAGE_PROVIDER")?.toLowerCase();
    if (explicit === "s3") return "s3";
    if (explicit === "local" || explicit === "local-disk" || explicit === "disk") return "local-disk";
    return this.s3.configured ? "s3" : "local-disk";
  },

  /** The raw provider request, so diagnostics can say "you asked for X". */
  get explicitProvider(): string | undefined {
    return env("DOCUMENT_STORAGE") ?? env("STORAGE_PROVIDER");
  },

  /**
   * Where the local-disk provider keeps its objects.
   *
   * Configurable rather than hardcoded to `process.cwd()/uploads` for two
   * reasons, one of which was a bug:
   *
   *   - A deployment with a mounted volume (a Railway volume, a Docker bind
   *     mount) needs to point at the mount path, and `cwd` is not it. That is the
   *     one legitimate way to make local disk durable.
   *   - The tests could otherwise only redirect it with `process.chdir()`, which
   *     is a no-op inside a vitest worker thread. The round-trip assertions still
   *     passed — reads and writes agreed — while the files were being written into
   *     the repository working tree. A storage layer whose location cannot be
   *     redirected is a storage layer whose tests write to wherever they happen to
   *     be running.
   *
   * Resolved on every access so a test can change it between cases.
   */
  get localRoot(): string {
    return env("DOCUMENT_STORAGE_LOCAL_ROOT") ?? path.join(process.cwd(), "uploads");
  },

  s3: {
    /**
     * Bucket name. Accepts several spellings because this is the single variable
     * whose absence turns the whole feature off, and the cost of accepting an
     * alias is nil next to the cost of an operator setting `S3_BUCKET` and
     * getting no explanation for why nothing changed.
     */
    get bucket(): string | undefined {
      return (
        env("KYC_S3_BUCKET") ??
        env("DOCUMENTS_S3_BUCKET") ??
        env("AWS_S3_BUCKET") ??
        env("S3_BUCKET") ??
        env("S3_BUCKET_NAME")
      );
    },
    get region(): string {
      return (
        env("KYC_S3_REGION") ??
        env("AWS_S3_REGION") ??
        env("S3_REGION") ??
        env("AWS_REGION") ??
        env("AWS_DEFAULT_REGION") ??
        "us-east-1"
      );
    },
    /**
     * Custom endpoint, for S3-compatible stores (Cloudflare R2, MinIO, Backblaze).
     *
     * Supported because the alternative — an operator on R2 having no way to use
     * this at all — is worse than the small amount of surface it adds. AWS S3
     * itself needs no endpoint.
     */
    get endpoint(): string | undefined {
      return env("KYC_S3_ENDPOINT") ?? env("AWS_S3_ENDPOINT") ?? env("S3_ENDPOINT");
    },
    /** R2 and MinIO need path-style addressing; AWS S3 does not. */
    get forcePathStyle(): boolean {
      const raw = (env("S3_FORCE_PATH_STYLE") ?? env("KYC_S3_FORCE_PATH_STYLE"))?.toLowerCase();
      if (raw === "true") return true;
      if (raw === "false") return false;
      // A custom endpoint is almost always a path-style store, so default to it
      // rather than making every R2 deployment discover a second variable.
      return !!storageConfig.s3.endpoint;
    },
    /**
     * Credentials, accepting prefixed aliases and the legacy AWS spellings.
     *
     * The precedence and the legacy names mirror ai/config/AIConfig exactly, and
     * for the same reason: the live deployment had `AWS_SECRET_ACCESS_KEY` set
     * correctly next to `AWS_ACCESS_KEY` (missing the `_ID`), so the pair never
     * completed and the feature reported itself unconfigured with no indication
     * why. Two modules resolving AWS credentials by different rules would be a
     * worse trap than one lenient rule applied consistently.
     */
    get accessKeyId(): string | undefined {
      return (
        env("AWS_ACCESS_KEY_ID") ??
        env("KYC_S3_ACCESS_KEY_ID") ??
        env("S3_ACCESS_KEY_ID") ??
        env("AWS_ACCESS_KEY")
      );
    },
    get secretAccessKey(): string | undefined {
      return (
        env("AWS_SECRET_ACCESS_KEY") ??
        env("KYC_S3_SECRET_ACCESS_KEY") ??
        env("S3_SECRET_ACCESS_KEY") ??
        env("AWS_SECRET_KEY")
      );
    },
    get sessionToken(): string | undefined {
      return env("AWS_SESSION_TOKEN") ?? env("S3_SESSION_TOKEN");
    },
    /**
     * Server-side encryption.
     *
     * Defaults to AES256 rather than to nothing. These objects are Nigerian
     * customers' passports, driver's licences and utility bills; encryption at
     * rest is free on S3 and the default should not be the weaker one. Set
     * `KYC_S3_SSE=aws:kms` with `KYC_S3_KMS_KEY_ID` for a customer-managed key.
     */
    get serverSideEncryption(): string | undefined {
      const raw = env("KYC_S3_SSE") ?? env("S3_SSE");
      if (raw?.toLowerCase() === "none") return undefined;
      return raw ?? "AES256";
    },
    get kmsKeyId(): string | undefined {
      return env("KYC_S3_KMS_KEY_ID") ?? env("S3_KMS_KEY_ID");
    },
    /**
     * A bucket AND a way to authenticate.
     *
     * Explicit keys are optional because a host that provides a role (ECS task
     * role, EKS IRSA, EC2 instance profile) is the better deployment and there
     * are no long-lived secrets to leak. Railway has no instance role so it will
     * use keys, but hard-requiring them here would block the safer option.
     */
    get configured(): boolean {
      if (!storageConfig.s3.bucket) return false;
      const hasExplicitKeys = !!(
        storageConfig.s3.accessKeyId && storageConfig.s3.secretAccessKey
      );
      const hasAmbientRole = !!(
        process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
        process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
        process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
        process.env.AWS_PROFILE
      );
      return hasExplicitKeys || hasAmbientRole;
    },
    get credentialSource(): "explicit-keys" | "ambient-role" | "none" {
      if (storageConfig.s3.accessKeyId && storageConfig.s3.secretAccessKey) return "explicit-keys";
      return storageConfig.s3.configured ? "ambient-role" : "none";
    },
  },

  /**
   * WHICH variables are present — names and booleans only, never values.
   *
   * Exists for the same reason as the AI equivalent: `configured: false` on its
   * own is undiagnosable. An operator who has "added the AWS variables on
   * Railway" and still sees documents vanish cannot tell whether the bucket name
   * is missing, misspelled, or set on the wrong service. Enumerating the
   * candidate names answers it in one request.
   */
  get credentialDiagnostics() {
    const names = [
      // Bucket, in precedence order.
      "KYC_S3_BUCKET",
      "DOCUMENTS_S3_BUCKET",
      "AWS_S3_BUCKET",
      "S3_BUCKET",
      "S3_BUCKET_NAME",
      // Credentials.
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "KYC_S3_ACCESS_KEY_ID",
      "KYC_S3_SECRET_ACCESS_KEY",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
      // Legacy spellings, reported separately so a near-miss is obvious.
      "AWS_ACCESS_KEY",
      "AWS_SECRET_KEY",
      "AWS_SESSION_TOKEN",
      // Region and addressing.
      "KYC_S3_REGION",
      "AWS_S3_REGION",
      "S3_REGION",
      "AWS_REGION",
      "AWS_DEFAULT_REGION",
      "KYC_S3_ENDPOINT",
      "S3_ENDPOINT",
      "S3_FORCE_PATH_STYLE",
      // Encryption and provider selection.
      "KYC_S3_SSE",
      "KYC_S3_KMS_KEY_ID",
      "DOCUMENT_STORAGE",
      "STORAGE_PROVIDER",
      "DOCUMENT_STORAGE_LOCAL_ROOT",
      // Ambient-role indicators. Their presence means credentials come from the
      // host and explicit keys are not required.
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_PROFILE",
    ];
    const present: Record<string, boolean> = {};
    for (const n of names) present[n] = env(n) !== undefined;

    const hasBucket = !!storageConfig.s3.bucket;
    const hasKeyId = !!storageConfig.s3.accessKeyId;
    const hasSecret = !!storageConfig.s3.secretAccessKey;

    const missing: string[] = [];
    if (!hasBucket) missing.push("KYC_S3_BUCKET (or S3_BUCKET / AWS_S3_BUCKET)");
    if (!hasKeyId) missing.push("AWS_ACCESS_KEY_ID (or KYC_S3_ACCESS_KEY_ID)");
    if (!hasSecret) missing.push("AWS_SECRET_ACCESS_KEY (or KYC_S3_SECRET_ACCESS_KEY)");

    /**
     * Names that are ALMOST right.
     *
     * A near-miss is the hardest misconfiguration to see: the variable is
     * present, spelled plausibly, and scanning the list gives no hint anything
     * is wrong. This is what actually happened in production — `AWS_ACCESS_KEY`
     * sitting next to a correct `AWS_SECRET_ACCESS_KEY`.
     */
    const legacyNames: string[] = [];
    if (present.AWS_ACCESS_KEY && !present.AWS_ACCESS_KEY_ID) {
      legacyNames.push("AWS_ACCESS_KEY is set but the standard name is AWS_ACCESS_KEY_ID");
    }
    if (present.AWS_SECRET_KEY && !present.AWS_SECRET_ACCESS_KEY) {
      legacyNames.push("AWS_SECRET_KEY is set but the standard name is AWS_SECRET_ACCESS_KEY");
    }

    const active = storageConfig.provider;
    const forced = storageConfig.explicitProvider?.toLowerCase();
    const forcedToDisk = forced === "local" || forced === "local-disk" || forced === "disk";

    /*
     * Ordered most-specific first, and each branch states a DIFFERENT cause.
     *
     * The ordering matters more than it looks: a bucket set with no credentials
     * makes `configured` false, which makes `provider` fall back to local disk —
     * so a naive "local disk and a bucket exists" branch blames DOCUMENT_STORAGE
     * for a problem that is actually a missing key pair, and sends the operator to
     * delete a variable they never set.
     */
    let hint: string | null = null;
    if (legacyNames.length) {
      hint =
        `${legacyNames.join("; ")}. Accepted for compatibility, but rename for the ` +
        "AWS SDK's own credential chain to work too.";
    } else if (hasBucket && forcedToDisk) {
      hint =
        `A bucket is configured but ${storageConfig.explicitProvider} was requested via ` +
        "DOCUMENT_STORAGE, so documents go to the container filesystem. Remove that " +
        "variable to use S3.";
    } else if (hasBucket && !storageConfig.s3.configured) {
      hint =
        "A bucket is set but no credentials were found, so S3 cannot be used and " +
        "documents are falling back to the container filesystem — where Railway " +
        "destroys them on the next deploy. Set AWS_ACCESS_KEY_ID and " +
        "AWS_SECRET_ACCESS_KEY (or run on a host with an instance role).";
    } else if (active === "local-disk") {
      hint =
        "No bucket configured, so documents are written to the container filesystem. " +
        "On Railway that filesystem is ephemeral: every uploaded identity document is " +
        "destroyed on the next deploy or restart. Set KYC_S3_BUCKET.";
    } else if (!hasKeyId || !hasSecret) {
      hint =
        "A bucket is set and no explicit keys were found, so the AWS SDK's ambient " +
        "credential chain will be used. That is correct on a host with an instance " +
        "role; on Railway there is none, and uploads will fail with ACCESS_DENIED.";
    }

    return {
      present,
      resolved: {
        provider: active,
        bucket: storageConfig.s3.bucket ?? null,
        region: storageConfig.s3.region,
        endpoint: storageConfig.s3.endpoint ?? null,
        credentialSource: storageConfig.s3.credentialSource,
        configured: storageConfig.s3.configured,
      },
      missing,
      legacyNames,
      hint,
    };
  },
};
