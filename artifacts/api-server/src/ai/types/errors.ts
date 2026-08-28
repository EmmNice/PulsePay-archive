/**
 * Unified AI error hierarchy.
 *
 * Provider-specific exceptions are mapped to one of these before they escape the
 * adapter layer, so features catch AI failures without knowing which provider
 * produced them. Mirrors payment/types/errors.ts deliberately: the two layers
 * have the same problem and should read the same way.
 */

export type AIErrorCode =
  | "AUTHENTICATION_ERROR"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "MODEL_UNAVAILABLE"
  | "PROVIDER_UNAVAILABLE"
  | "EMPTY_RESPONSE"
  | "MALFORMED_RESPONSE"
  | "NOT_CONFIGURED"
  | "CONTENT_FILTERED";

export class AIError extends Error {
  readonly code: AIErrorCode;
  readonly provider: string;
  readonly retryable: boolean;
  readonly originalError?: unknown;

  constructor(opts: {
    code: AIErrorCode;
    provider: string;
    message: string;
    retryable: boolean;
    originalError?: unknown;
  }) {
    super(opts.message);
    this.name = this.constructor.name;
    this.code = opts.code;
    this.provider = opts.provider;
    this.retryable = opts.retryable;
    this.originalError = opts.originalError;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Credentials rejected: wrong key, expired key, missing IAM permission. */
export class AIAuthenticationError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "AUTHENTICATION_ERROR", provider, message, retryable: false, originalError });
  }
}

/** Throttled. Retryable with backoff. */
export class AIRateLimitError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "RATE_LIMITED", provider, message, retryable: true, originalError });
  }
}

export class AITimeoutError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "TIMEOUT", provider, message, retryable: true, originalError });
  }
}

/**
 * The requested model does not exist, is not enabled for this account, or is not
 * available in the configured region. Not retryable — the configuration is wrong.
 */
export class AIModelUnavailableError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "MODEL_UNAVAILABLE", provider, message, retryable: false, originalError });
  }
}

export class AIProviderUnavailableError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "PROVIDER_UNAVAILABLE", provider, message, retryable: true, originalError });
  }
}

/**
 * The call succeeded but produced no usable text.
 *
 * Its own class because it is not an outage and callers routinely want to treat
 * it differently: reasoning models can spend their whole output budget on
 * internal tokens and finish with an empty completion, which is a prompt or
 * token-budget problem, not a provider problem.
 */
export class AIEmptyResponseError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "EMPTY_RESPONSE", provider, message, retryable: true, originalError });
  }
}

/** Structured output requested, but the model did not return parseable JSON. */
export class AIMalformedResponseError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "MALFORMED_RESPONSE", provider, message, retryable: true, originalError });
  }
}

/** No credentials configured for the selected provider. */
export class AINotConfiguredError extends AIError {
  constructor(provider: string, message: string) {
    super({ code: "NOT_CONFIGURED", provider, message, retryable: false });
  }
}

/** The provider's safety filters blocked the request or the response. */
export class AIContentFilteredError extends AIError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "CONTENT_FILTERED", provider, message, retryable: false, originalError });
  }
}

/**
 * Map an unknown provider exception onto the hierarchy.
 *
 * Deliberately matches on the provider's own error *names* first (AWS SDK sets
 * `name` to the service exception, e.g. ThrottlingException) and falls back to
 * message text, because message wording changes between SDK versions while the
 * exception names are part of the API contract.
 */
export function classifyAIError(provider: string, err: unknown): AIError {
  if (err instanceof AIError) return err;

  const anyErr = err as any;
  const name = String(anyErr?.name ?? "");
  const message = String(anyErr?.message ?? err ?? "unknown AI error");
  const lower = message.toLowerCase();
  const status = Number(anyErr?.$metadata?.httpStatusCode ?? anyErr?.status ?? 0);

  // AWS SDK service exceptions, by name.
  if (/AccessDenied|UnrecognizedClient|InvalidSignature|Unauthorized|Forbidden/i.test(name)) {
    return new AIAuthenticationError(provider, message, err);
  }
  if (/Throttling|TooManyRequests|LimitExceeded/i.test(name)) {
    return new AIRateLimitError(provider, message, err);
  }
  if (/Timeout|TimedOut|AbortError/i.test(name) || lower.includes("timeout") || lower.includes("aborted")) {
    return new AITimeoutError(provider, message, err);
  }
  if (/ResourceNotFound|ValidationException|ModelNotReady|ModelError/i.test(name)) {
    // A Bedrock ValidationException on an inference call is almost always a bad
    // or unentitled model id, which is a configuration fault, not a bad request
    // from the customer.
    return new AIModelUnavailableError(provider, message, err);
  }
  if (/ServiceUnavailable|InternalServer|ServiceQuotaExceeded|ModelTimeout/i.test(name)) {
    return new AIProviderUnavailableError(provider, message, err);
  }
  if (/ContentFilter|Blocked|Safety/i.test(name) || lower.includes("safety") || lower.includes("blocked")) {
    return new AIContentFilteredError(provider, message, err);
  }

  // Generic HTTP status fallbacks (Gemini reports through plain errors).
  if (status === 401 || status === 403 || lower.includes("api key not valid") || lower.includes("api_key_invalid")) {
    return new AIAuthenticationError(provider, message, err);
  }
  if (status === 429 || lower.includes("quota") || lower.includes("rate limit")) {
    return new AIRateLimitError(provider, message, err);
  }
  if (status === 404 || lower.includes("model not found")) {
    return new AIModelUnavailableError(provider, message, err);
  }
  if (status >= 500) {
    return new AIProviderUnavailableError(provider, message, err);
  }

  return new AIProviderUnavailableError(provider, message, err);
}
