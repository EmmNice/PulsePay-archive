/**
 * The error taxonomy.
 *
 * Prompt §27 requires these to be distinguishable rather than collapsed into one
 * failure. The distinctions that matter most:
 *
 *   `provider_timeout` and `provider_status_unknown` are NOT payment failures. A
 *   request that timed out may well have moved money. Rendering either as "payment
 *   failed" is the single most damaging mistake available here, because it invites
 *   a retry that charges twice, and it tells a customer their payment did not go
 *   through when it may have.
 *
 *   `not_found` rather than `forbidden` for another tenant's resource. A 403
 *   confirms the thing exists, which is a disclosure in itself — an attacker
 *   enumerating ids learns which are real. Row-level security makes this the
 *   natural outcome anyway: a cross-tenant read returns zero rows, so the
 *   repository genuinely cannot distinguish "not yours" from "not there", and
 *   neither can the response.
 */

export type ErrorCode =
  | "validation_error"
  | "authentication_error"
  | "authorization_error"
  | "mfa_required"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "environment_mismatch"
  | "provider_error"
  | "provider_timeout"
  | "provider_status_unknown"
  | "not_implemented"
  | "internal_error";

const STATUS: Record<ErrorCode, number> = {
  validation_error: 400,
  authentication_error: 401,
  authorization_error: 403,
  mfa_required: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  environment_mismatch: 400,
  provider_error: 502,
  // 202: the request was accepted and its outcome is genuinely not yet known.
  // Neither 200 nor 500 is honest about an indeterminate money movement.
  provider_timeout: 202,
  provider_status_unknown: 202,
  not_implemented: 501,
  internal_error: 500,
};

/**
 * Whether the caller may safely retry.
 *
 * Deliberately false for the indeterminate cases. Those are the ones where a
 * retry risks charging twice, and they must be resolved by verification against
 * the provider instead.
 */
const RETRYABLE: Record<ErrorCode, boolean> = {
  validation_error: false,
  authentication_error: false,
  authorization_error: false,
  mfa_required: false,
  not_found: false,
  conflict: false,
  rate_limited: true,
  environment_mismatch: false,
  provider_error: true,
  provider_timeout: false,
  provider_status_unknown: false,
  not_implemented: false,
  internal_error: false,
};

export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    readonly code: ErrorCode,
    message: string,
    /** Safe to return to the caller. Never contains internal detail or a secret. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.status = STATUS[code];
    this.retryable = RETRYABLE[code];
  }

  /**
   * The response body.
   *
   * Only the fields listed here are ever serialised, so an internal property added
   * to a subclass later cannot leak into a response by accident.
   */
  toResponse(): {
    error: { code: ErrorCode; message: string; retryable: boolean; details?: Record<string, unknown> };
  } {
    return {
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export const errors = {
  validation: (message: string, details?: Record<string, unknown>) =>
    new ApiError("validation_error", message, details),

  authentication: (message = "Authentication failed.") =>
    new ApiError("authentication_error", message),

  authorization: (message: string) => new ApiError("authorization_error", message),

  mfaRequired: (message = "Two-factor authentication is required.") =>
    new ApiError("mfa_required", message),

  /**
   * For anything the caller is not entitled to see, whether or not it exists.
   *
   * The parameter is the resource *type*, never a hint about existence.
   */
  notFound: (resource: string) => new ApiError("not_found", `${resource} not found.`),

  conflict: (message: string, details?: Record<string, unknown>) =>
    new ApiError("conflict", message, details),

  rateLimited: (retryAfterSeconds: number) =>
    new ApiError("rate_limited", "Too many requests.", { retryAfterSeconds }),

  environmentMismatch: (message: string) => new ApiError("environment_mismatch", message),

  provider: (message: string, details?: Record<string, unknown>) =>
    new ApiError("provider_error", message, details),

  providerTimeout: (message = "The payment provider did not respond in time. The outcome is unknown and is being verified.") =>
    new ApiError("provider_timeout", message),

  providerStatusUnknown: (
    message = "The outcome of this operation is not yet known. It is being verified against the provider.",
  ) => new ApiError("provider_status_unknown", message),

  /**
   * For a capability the provider has not confirmed.
   *
   * Names the requirement rather than failing vaguely, so an integrator knows it is
   * blocked on configuration rather than on their own code.
   */
  notImplemented: (message: string, details?: Record<string, unknown>) =>
    new ApiError("not_implemented", message, details),

  internal: (message = "An unexpected error occurred.") => new ApiError("internal_error", message),
};

/**
 * Convert an unknown thrown value into a safe response.
 *
 * Anything unrecognised becomes a generic 500. The original is returned separately
 * for logging rather than being folded into the message, because a stack trace or
 * a database error string in a response body is an information disclosure.
 */
export function toApiError(thrown: unknown): { error: ApiError; internal: unknown } {
  if (thrown instanceof ApiError) return { error: thrown, internal: null };
  return { error: errors.internal(), internal: thrown };
}
