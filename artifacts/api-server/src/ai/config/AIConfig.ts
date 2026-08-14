import type { AIProviderName, } from "../types/IAIProvider.js";
import type { AITask } from "../types/dtos.js";

/**
 * AI configuration, read from the environment on every access.
 *
 * Getters rather than captured constants, matching payment/config/PaymentConfig:
 * tests change process.env between cases, and a module-load snapshot silently
 * ignores them.
 *
 * Model ids are configuration, never literals in feature code. Switching the
 * general assistant to a cheaper model, or Fin to a stronger one, is a Railway
 * variable change and a restart.
 */

/** Fallbacks used when no model id is configured for a task. */
const DEFAULT_BEDROCK_MODELS: Record<AITask, string> = {
  // Cheap and fast: the support assistant answers from a knowledge base and does
  // not need a reasoning model.
  general: "anthropic.claude-3-5-haiku-20241022-v1:0",
  // Fin reasons over the customer's own transactions, where a weak model
  // produces confident nonsense about their money.
  fin: "anthropic.claude-3-5-sonnet-20241022-v2:0",
};

const DEFAULT_GEMINI_MODELS: Record<AITask, string> = {
  general: "gemini-2.5-flash",
  fin: "gemini-2.5-flash",
};

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  // Railway values are pasted by hand; a trailing space in a model id or region
  // produces an opaque provider rejection.
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Explicitly typed because the nested getters refer back to `aiConfig` (the
 * provider default depends on whether Bedrock is configured), and TypeScript
 * cannot infer a type that appears in its own initialiser.
 */
interface AIConfigShape {
  readonly provider: AIProviderName;
  readonly fallbackProvider: AIProviderName | null;
  readonly requestTimeoutMs: number;
  readonly bedrock: {
    readonly region: string;
    readonly accessKeyId: string | undefined;
    readonly secretAccessKey: string | undefined;
    readonly sessionToken: string | undefined;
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
  /**
   * Which provider is active. Defaults to bedrock so a deployment that has
   * configured AWS gets it without another variable; falls back to gemini only
   * if Bedrock is not configured at all and a Gemini key exists.
   */
  get provider(): AIProviderName {
    const explicit = env("AI_PROVIDER")?.toLowerCase();
    if (explicit === "bedrock" || explicit === "gemini") return explicit;
    if (this.bedrock.configured) return "bedrock";
    if (this.gemini.configured) return "gemini";
    return "bedrock";
  },

  /**
   * Optional second provider, tried only when the active one fails.
   *
   * Off unless explicitly set. A silent automatic fallback would hide a broken
   * primary provider and spend money at two vendors while looking healthy — the
   * point of this is a deliberate rollback path during the Bedrock rollout, not
   * permanent redundancy.
   */
  get fallbackProvider(): AIProviderName | null {
    const raw = env("AI_FALLBACK_PROVIDER")?.toLowerCase();
    if (raw !== "bedrock" && raw !== "gemini") return null;
    return raw === this.provider ? null : raw;
  },

  /** Hard ceiling on a single model call. */
  get requestTimeoutMs(): number {
    const raw = Number(env("AI_REQUEST_TIMEOUT_MS"));
    return Number.isFinite(raw) && raw > 0 ? raw : 30_000;
  },

  bedrock: {
    get region(): string {
      return env("AI_BEDROCK_REGION") ?? env("AWS_REGION") ?? "us-east-1";
    },
    get accessKeyId(): string | undefined {
      return env("AWS_ACCESS_KEY_ID");
    },
    get secretAccessKey(): string | undefined {
      return env("AWS_SECRET_ACCESS_KEY");
    },
    get sessionToken(): string | undefined {
      return env("AWS_SESSION_TOKEN");
    },
    /**
     * Explicit keys are optional on purpose.
     *
     * On a host that provides a role (ECS task role, EKS IRSA, EC2 instance
     * profile) the SDK's default credential chain is the recommended path and
     * there are no long-lived secrets to leak. Railway has no instance role, so
     * it will use keys — but hard-requiring them here would block the better
     * deployment. `configured` therefore means "we have a region and either
     * explicit keys or an ambient provider", and a genuinely unauthenticated
     * call fails as AUTHENTICATION_ERROR, which is accurate and diagnosable.
     */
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
    /** How credentials will be resolved, for diagnostics. Never a secret value. */
    get credentialSource(): "explicit-keys" | "ambient-role" | "none" {
      if (aiConfig.bedrock.accessKeyId && aiConfig.bedrock.secretAccessKey) return "explicit-keys";
      return aiConfig.bedrock.configured ? "ambient-role" : "none";
    },
  },

  gemini: {
    get apiKey(): string | undefined {
      return env("GEMINI_API_KEY");
    },
    get configured(): boolean {
      return !!aiConfig.gemini.apiKey;
    },
  },

  /**
   * Model id for a task on a provider.
   *
   * GENERAL_AI_MODEL / FIN_AI_MODEL are provider-agnostic by design: switching
   * AI_PROVIDER without also rewriting both model variables would otherwise send
   * a Gemini model id to Bedrock. The provider-prefixed variables exist for the
   * transition window, when both providers need their own ids configured at once.
   */
  modelFor(task: AITask, provider: AIProviderName = aiConfig.provider): string {
    const prefix = provider === "bedrock" ? "BEDROCK" : "GEMINI";
    const taskVar = task === "general" ? "GENERAL_AI_MODEL" : "FIN_AI_MODEL";
    const specific = env(`${prefix}_${taskVar}`);
    if (specific) return specific;

    const generic = env(taskVar);
    if (generic) return generic;

    return provider === "bedrock" ? DEFAULT_BEDROCK_MODELS[task] : DEFAULT_GEMINI_MODELS[task];
  },

  /** Per-task output ceiling. Fin needs room; the support assistant does not. */
  maxOutputTokensFor(task: AITask): number {
    const raw = Number(env(task === "fin" ? "FIN_AI_MAX_TOKENS" : "GENERAL_AI_MAX_TOKENS"));
    if (Number.isFinite(raw) && raw > 0) return raw;
    return task === "fin" ? 2048 : 800;
  },
};

export const AI_MODEL_DEFAULTS = { bedrock: DEFAULT_BEDROCK_MODELS, gemini: DEFAULT_GEMINI_MODELS };
