import type { AIProviderName, } from "../types/IAIProvider.js";
import type { AITask } from "../types/dtos.js";

const DEFAULT_BEDROCK_MODELS: Record<AITask, string> = {
  general: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  fin: "us.anthropic.claude-sonnet-4-6",
};

const DEFAULT_GEMINI_MODELS: Record<AITask, string> = {
  general: "gemini-2.5-flash",
  fin: "gemini-2.5-flash",
};

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

interface AIConfigShape {
  readonly provider: AIProviderName;
  readonly fallbackProvider: AIProviderName | null;
  readonly requestTimeoutMs: number;
  readonly credentialDiagnostics: {
    present: Record<string, boolean>;
    resolved: { region: string; credentialSource: string; configured: boolean };
    missing: string[];
    legacyNames: string[];
    hint: string | null;
  };
  readonly bedrock: {
    readonly region: string;
    readonly accessKeyId: string | undefined;
    readonly secretAccessKey: string | undefined;
    readonly sessionToken: string | undefined;
    readonly roleArn: string | undefined;
    readonly roleExternalId: string | undefined;
    readonly fallbackModel: string | undefined;
    readonly configured: boolean;
    readonly credentialSource: "explicit-keys" | "ambient-role" | "none";
  };
  readonly gemini: {
    readonly apiKey: string | undefined;
    readonly configured: boolean;
  };
  modelFor(task: AITask, provider?: AIProviderName): string;
  maxOutputTokensFor(task: AITask): number;
}

export const aiConfig: AIConfigShape = {
  get provider(): AIProviderName {
    const explicit = env("AI_PROVIDER")?.toLowerCase();
    if (explicit === "bedrock" || explicit === "gemini") return explicit;
    if (this.bedrock.configured) return "bedrock";
    if (this.gemini.configured) return "gemini";
    return "bedrock";
  },

  get fallbackProvider(): AIProviderName | null {
    const raw = env("AI_FALLBACK_PROVIDER")?.toLowerCase();
    if (raw !== "bedrock" && raw !== "gemini") return null;
    return raw === this.provider ? null : raw;
  },

  get requestTimeoutMs(): number {
    const raw = Number(env("AI_REQUEST_TIMEOUT_MS"));
    return Number.isFinite(raw) && raw > 0 ? raw : 30_000;
  },

  bedrock: {
    get region(): string {
      return env("AI_BEDROCK_REGION") ?? env("AWS_REGION") ?? "us-east-1";
    },
    get accessKeyId(): string | undefined {
      return (
        env("AWS_ACCESS_KEY_ID") ??
        env("AI_BEDROCK_ACCESS_KEY_ID") ??
        env("AWS_ACCESS_KEY")
      );
    },
    get secretAccessKey(): string | undefined {
      return (
        env("AWS_SECRET_ACCESS_KEY") ??
        env("AI_BEDROCK_SECRET_ACCESS_KEY") ??
        env("AWS_SECRET_KEY")
      );
    },
    get sessionToken(): string | undefined {
      return env("AWS_SESSION_TOKEN") ?? env("AI_BEDROCK_SESSION_TOKEN");
    },
    /** Role in another AWS account to assume for model calls (Claude lives there). */
    get roleArn(): string | undefined {
      return env("AI_BEDROCK_ROLE_ARN");
    },
    get roleExternalId(): string | undefined {
      return env("AI_BEDROCK_ROLE_EXTERNAL_ID");
    },
    /** Model tried with this account's own credentials when the assumed-role call fails. */
    get fallbackModel(): string | undefined {
      return env("AI_BEDROCK_FALLBACK_MODEL");
    },
    get configured(): boolean {
      if (!aiConfig.bedrock.region) return false;
      const hasExplicitKeys = !!(aiConfig.bedrock.accessKeyId && aiConfig.bedrock.secretAccessKey);
      const hasAmbientRole = !!(
        process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
        process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
        process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
        process.env.AWS_PROFILE
      );
      return hasExplicitKeys || hasAmbientRole;
    },
    get credentialSource(): "explicit-keys" | "ambient-role" | "none" {
      if (aiConfig.bedrock.accessKeyId && aiConfig.bedrock.secretAccessKey) return "explicit-keys";
      return aiConfig.bedrock.configured ? "ambient-role" : "none";
    },
  },

  get credentialDiagnostics(): {
    present: Record<string, boolean>;
    resolved: { region: string; credentialSource: string; configured: boolean };
    missing: string[];
    legacyNames: string[];
    hint: string | null;
  } {
    const names = [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AI_BEDROCK_ACCESS_KEY_ID",
      "AI_BEDROCK_SECRET_ACCESS_KEY",
      "AWS_ACCESS_KEY",
      "AWS_SECRET_KEY",
      "AWS_SESSION_TOKEN",
      "AI_BEDROCK_REGION",
      "AWS_REGION",
      "AI_PROVIDER",
      "AWS_BEDROCK_MODEL_ID",
      "GENERAL_AI_MODEL",
      "FIN_AI_MODEL",
      "BEDROCK_GENERAL_AI_MODEL",
      "BEDROCK_FIN_AI_MODEL",
      "GEMINI_API_KEY",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_PROFILE",
    ];
    const present: Record<string, boolean> = {};
    for (const n of names) present[n] = env(n) !== undefined;

    const hasKeyId =
      present.AWS_ACCESS_KEY_ID || present.AI_BEDROCK_ACCESS_KEY_ID || present.AWS_ACCESS_KEY;
    const hasSecret =
      present.AWS_SECRET_ACCESS_KEY || present.AI_BEDROCK_SECRET_ACCESS_KEY || present.AWS_SECRET_KEY;

    const missing: string[] = [];
    if (!hasKeyId) missing.push("AWS_ACCESS_KEY_ID (or AI_BEDROCK_ACCESS_KEY_ID)");
    if (!hasSecret) missing.push("AWS_SECRET_ACCESS_KEY (or AI_BEDROCK_SECRET_ACCESS_KEY)");

    const legacyNames: string[] = [];
    if (present.AWS_ACCESS_KEY && !present.AWS_ACCESS_KEY_ID) {
      legacyNames.push("AWS_ACCESS_KEY is set but the standard name is AWS_ACCESS_KEY_ID");
    }
    if (present.AWS_SECRET_KEY && !present.AWS_SECRET_ACCESS_KEY) {
      legacyNames.push("AWS_SECRET_KEY is set but the standard name is AWS_SECRET_ACCESS_KEY");
    }

    let hint: string | null = null;
    if (legacyNames.length) {
      hint = `${legacyNames.join("; ")}. Accepted for compatibility, but rename for the AWS SDK's own credential chain to work too.`;
    } else if (aiConfig.bedrock.configured) {
      hint = null;
    } else if (hasKeyId && !hasSecret) {
      hint = "An access key id is set but the secret access key is not. Both are required.";
    } else if (!hasKeyId && hasSecret) {
      hint =
        "A secret access key is set but the access key id is not. Both are required — check for a near-miss spelling such as AWS_ACCESS_KEY instead of AWS_ACCESS_KEY_ID.";
    } else {
      hint =
        "No Bedrock credentials are visible to the server process. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY on the API service (not only on the project), then redeploy so the process restarts with them.";
    }

    return {
      present,
      resolved: {
        region: aiConfig.bedrock.region,
        credentialSource: aiConfig.bedrock.credentialSource,
        configured: aiConfig.bedrock.configured,
      },
      missing,
      legacyNames,
      hint,
    };
  },

  gemini: {
    get apiKey(): string | undefined {
      return env("GEMINI_API_KEY");
    },
    get configured(): boolean {
      return !!aiConfig.gemini.apiKey;
    },
  },

  modelFor(task: AITask, provider: AIProviderName = aiConfig.provider): string {
    const prefix = provider === "bedrock" ? "BEDROCK" : "GEMINI";
    const taskVar = task === "general" ? "GENERAL_AI_MODEL" : "FIN_AI_MODEL";
    const specific = env(`${prefix}_${taskVar}`);
    if (specific) return specific;

    const generic = env(taskVar);
    if (generic) return generic;

    if (provider === "bedrock") {
      const singleId = env("AWS_BEDROCK_MODEL_ID");
      if (singleId) return singleId;
      return DEFAULT_BEDROCK_MODELS[task];
    }

    return DEFAULT_GEMINI_MODELS[task];
  },

  maxOutputTokensFor(task: AITask): number {
    const raw = Number(env(task === "fin" ? "FIN_AI_MAX_TOKENS" : "GENERAL_AI_MAX_TOKENS"));
    if (Number.isFinite(raw) && raw > 0) return raw;
    return task === "fin" ? 2048 : 800;
  },
};

export const AI_MODEL_DEFAULTS = { bedrock: DEFAULT_BEDROCK_MODELS, gemini: DEFAULT_GEMINI_MODELS };
