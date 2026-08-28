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

/**
 * Fallbacks used when no model id is configured for a task.
 *
 * These carry the `us.` geo-inference prefix deliberately. Anthropic models from
 * Claude 4 onwards are not callable on-demand by their bare foundation id: the
 * bare id raises a ValidationException, which classifyAIError reports as
 * MODEL_UNAVAILABLE. Deployments outside the US geo must override the region and
 * these ids together (`eu.`, `au.`, `jp.`, or `global.`).
 *
 * Model lifecycle is a real expiry, not a recommendation. The previous defaults
 * here were Claude 3.5 Haiku and 3.5 Sonnet, which reached end-of-life on
 * Bedrock on 19 Jun 2026 and 1 Mar 2026 respectively - a deployment that
 * configured AWS credentials and nothing else would have failed every call.
 * Re-check lifecycle status before an EOL date rather than after an outage.
 */
const DEFAULT_BEDROCK_MODELS: Record<AITask, string> = {
  // Cheap and fast: the support assistant answers from a knowledge base and does
  // not need a reasoning model. Haiku 4.5 is Active; its stated EOL floor is
  // 1 Oct 2026, so this default needs revisiting near that date.
  general: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  // Fin reasons over the customer's own transactions, where a weak model
  // produces confident nonsense about their money. Sonnet 4.6 is Active with no
  // announced EOL.
  fin: "us.anthropic.claude-sonnet-4-6",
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
    /**
     * Credentials, accepting a prefixed alias as well as the standard AWS names.
     *
     * `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` are the names the AWS SDK's own
     * default chain uses and remain the primary spelling. The `AI_BEDROCK_`-prefixed
     * aliases exist because:
     *
     *   - it matches the convention already established by AI_BEDROCK_REGION, so a
     *     reader who set that one expects the others to work the same way; and
     *   - some hosts reserve or inject their own `AWS_*` variables, and a platform
     *     that overwrites AWS_ACCESS_KEY_ID leaves no way to configure Bedrock at
     *     all without an alias.
     *
     * This is not a fallback that hides a problem: whichever name is set, the
     * credential source is reported by `credentialSource`, and
     * `credentialDiagnostics` names exactly which variables were found.
     */
    /**
     * Accepted spellings, in precedence order.
     *
     * `AWS_ACCESS_KEY` / `AWS_SECRET_KEY` are the LEGACY AWS names — older AWS SDKs
     * and boto accepted them, and they are still what people type from memory. The
     * live deployment had exactly this: `AWS_SECRET_ACCESS_KEY` set correctly
     * alongside `AWS_ACCESS_KEY` (missing the `_ID`), so the pair never completed
     * and Bedrock reported itself unconfigured with no indication why.
     *
     * Accepting them costs nothing — credentials are passed to the Bedrock client
     * explicitly, so we are not relying on the SDK to recognise the name — and it
     * removes a failure whose only symptom is an assistant that silently never
     * answers. The standard names remain first, and `credentialDiagnostics` reports
     * which spelling was actually found so the legacy one can be corrected.
     */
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

  /**
   * WHICH variables are present — names and booleans only, never values.
   *
   * This exists because `configured: false` on its own is undiagnosable. A
   * deployment that has "connected AWS" but still reports the assistant as
   * unconfigured gives the operator nothing to act on: they cannot tell whether the
   * key is missing, misspelled, set on the wrong service, or being stripped by the
   * platform. Enumerating the candidate names answers it in one request.
   *
   * Safe to expose to an authenticated admin: presence of a variable is not its
   * value, and the corresponding secret is never read here.
   */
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
      // Legacy spellings, reported separately so a near-miss is obvious.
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
      // Ambient-role indicators. Their presence means credentials come from the
      // host and explicit keys are not required.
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

    /**
     * Names that are ALMOST right.
     *
     * Called out explicitly because a near-miss is the hardest kind of
     * misconfiguration to see: the variable is present, spelled plausibly, and
     * scanning the list gives no hint that anything is wrong. This is what actually
     * happened in production — `AWS_ACCESS_KEY` sitting next to a correct
     * `AWS_SECRET_ACCESS_KEY`.
     */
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

  /**
   * Model id for a task on a provider.
   *
   * GENERAL_AI_MODEL / FIN_AI_MODEL are provider-agnostic by design: switching
   * AI_PROVIDER without also rewriting both model variables would otherwise send
   * a Gemini model id to Bedrock. The provider-prefixed variables exist for the
   * transition window, when both providers need their own ids configured at once.
   *
   * Precedence, highest first:
   *   1. BEDROCK_/GEMINI_ prefixed, per task
   *   2. GENERAL_AI_MODEL / FIN_AI_MODEL, per task, any provider
   *   3. AWS_BEDROCK_MODEL_ID - one id for both tasks, Bedrock only
   *   4. the compiled-in defaults above
   *
   * Step 3 exists because "one model id for the whole app" is the obvious first
   * assumption when wiring up Bedrock, and a variable that is silently ignored is
   * worse than one that is merely coarse. It applies the same model to the
   * support assistant and to Fin, which is a cost/quality compromise in both
   * directions - set the per-task variables to route them separately.
   */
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

  /** Per-task output ceiling. Fin needs room; the support assistant does not. */
  maxOutputTokensFor(task: AITask): number {
    const raw = Number(env(task === "fin" ? "FIN_AI_MAX_TOKENS" : "GENERAL_AI_MAX_TOKENS"));
    if (Number.isFinite(raw) && raw > 0) return raw;
    return task === "fin" ? 2048 : 800;
  },
};

export const AI_MODEL_DEFAULTS = { bedrock: DEFAULT_BEDROCK_MODELS, gemini: DEFAULT_GEMINI_MODELS };
