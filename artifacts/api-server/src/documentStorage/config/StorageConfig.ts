import path from "path";

export type StorageProviderName = "s3" | "local-disk";

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

const CREDENTIAL_SCHEMES: Array<{ scheme: string; id: string; secret: string }> = [
  { scheme: "KYC_S3_*", id: "KYC_S3_ACCESS_KEY_ID", secret: "KYC_S3_SECRET_ACCESS_KEY" },
  { scheme: "S3_*", id: "S3_ACCESS_KEY_ID", secret: "S3_SECRET_ACCESS_KEY" },
  { scheme: "AWS_* (standard)", id: "AWS_ACCESS_KEY_ID", secret: "AWS_SECRET_ACCESS_KEY" },
  { scheme: "AWS_* (legacy id)", id: "AWS_ACCESS_KEY", secret: "AWS_SECRET_ACCESS_KEY" },
  { scheme: "AWS_* (legacy)", id: "AWS_ACCESS_KEY", secret: "AWS_SECRET_KEY" },
];

function resolveCredentialPair():
  | { accessKeyId: string; secretAccessKey: string; scheme: string }
  | undefined {
  for (const { scheme, id, secret } of CREDENTIAL_SCHEMES) {
    const accessKeyId = env(id);
    const secretAccessKey = env(secret);
    if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey, scheme };
  }
  return undefined;
}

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
    readonly credentialScheme: string | null;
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
      credentialScheme: string | null;
      configured: boolean;
    };
    missing: string[];
    legacyNames: string[];
    mismatchedPairs: string[];
    hint: string | null;
  };
}

export const storageConfig: StorageConfigShape = {
  get provider(): StorageProviderName {
    const explicit = env("DOCUMENT_STORAGE")?.toLowerCase() ?? env("STORAGE_PROVIDER")?.toLowerCase();
    if (explicit === "s3") return "s3";
    if (explicit === "local" || explicit === "local-disk" || explicit === "disk") return "local-disk";
    return this.s3.configured ? "s3" : "local-disk";
  },

  get explicitProvider(): string | undefined {
    return env("DOCUMENT_STORAGE") ?? env("STORAGE_PROVIDER");
  },

  get localRoot(): string {
    return env("DOCUMENT_STORAGE_LOCAL_ROOT") ?? path.join(process.cwd(), "uploads");
  },

  s3: {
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
    get endpoint(): string | undefined {
      return env("KYC_S3_ENDPOINT") ?? env("AWS_S3_ENDPOINT") ?? env("S3_ENDPOINT");
    },
    get forcePathStyle(): boolean {
      const raw = (env("S3_FORCE_PATH_STYLE") ?? env("KYC_S3_FORCE_PATH_STYLE"))?.toLowerCase();
      if (raw === "true") return true;
      if (raw === "false") return false;
      return !!storageConfig.s3.endpoint;
    },
    get accessKeyId(): string | undefined {
      return resolveCredentialPair()?.accessKeyId;
    },
    get secretAccessKey(): string | undefined {
      return resolveCredentialPair()?.secretAccessKey;
    },
    get credentialScheme(): string | null {
      return resolveCredentialPair()?.scheme ?? null;
    },
    get sessionToken(): string | undefined {
      return env("AWS_SESSION_TOKEN") ?? env("S3_SESSION_TOKEN");
    },
    get serverSideEncryption(): string | undefined {
      const raw = env("KYC_S3_SSE") ?? env("S3_SSE");
      if (raw?.toLowerCase() === "none") return undefined;
      return raw ?? "AES256";
    },
    get kmsKeyId(): string | undefined {
      return env("KYC_S3_KMS_KEY_ID") ?? env("S3_KMS_KEY_ID");
    },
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

  get credentialDiagnostics() {
    const names = [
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
      "AWS_ACCESS_KEY",
      "AWS_SECRET_KEY",
      "AWS_SESSION_TOKEN",
      "KYC_S3_REGION",
      "AWS_S3_REGION",
      "S3_REGION",
      "AWS_REGION",
      "AWS_DEFAULT_REGION",
      "KYC_S3_ENDPOINT",
      "S3_ENDPOINT",
      "S3_FORCE_PATH_STYLE",
      "KYC_S3_SSE",
      "KYC_S3_KMS_KEY_ID",
      "DOCUMENT_STORAGE",
      "STORAGE_PROVIDER",
      "DOCUMENT_STORAGE_LOCAL_ROOT",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_PROFILE",
    ];
    const present: Record<string, boolean> = {};
    for (const n of names) present[n] = env(n) !== undefined;

    const hasBucket = !!storageConfig.s3.bucket;
    const pair = resolveCredentialPair();
    const hasKeyId = !!pair;
    const hasSecret = !!pair;

    const missing: string[] = [];
    if (!hasBucket) missing.push("KYC_S3_BUCKET (or S3_BUCKET / AWS_S3_BUCKET)");
    if (!pair) {
      const idNames = CREDENTIAL_SCHEMES.filter((s) => present[s.id]).map((s) => s.id);
      const secretNames = CREDENTIAL_SCHEMES.filter((s) => present[s.secret]).map((s) => s.secret);
      if (!idNames.length) missing.push("AWS_ACCESS_KEY_ID (or KYC_S3_ACCESS_KEY_ID / S3_ACCESS_KEY_ID)");
      if (!secretNames.length) {
        missing.push("AWS_SECRET_ACCESS_KEY (or KYC_S3_SECRET_ACCESS_KEY / S3_SECRET_ACCESS_KEY)");
      }
    }

    const mismatchedPairs: string[] = [];
    const schemesWithId = CREDENTIAL_SCHEMES.filter((s) => present[s.id]);
    const schemesWithSecret = CREDENTIAL_SCHEMES.filter((s) => present[s.secret]);
    const distinctIdNames = [...new Set(schemesWithId.map((s) => s.id))];
    const distinctSecretNames = [...new Set(schemesWithSecret.map((s) => s.secret))];
    if (distinctIdNames.length > 1 || distinctSecretNames.length > 1) {
      mismatchedPairs.push(
        `More than one credential naming scheme is set (ids: ${distinctIdNames.join(", ") || "none"}; ` +
          `secrets: ${distinctSecretNames.join(", ") || "none"}). ` +
          `Using the ${pair?.scheme ?? "(none)"} pair. If these are different key pairs, ` +
          "delete the ones that do not belong to the S3 user — a mixed pair fails as AccessDenied.",
      );
    }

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

    let hint: string | null = null;
    if (mismatchedPairs.length) {
      hint = mismatchedPairs.join(" ");
    } else if (legacyNames.length) {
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
        credentialScheme: storageConfig.s3.credentialScheme,
        configured: storageConfig.s3.configured,
      },
      missing,
      legacyNames,
      mismatchedPairs,
      hint,
    };
  },
};
