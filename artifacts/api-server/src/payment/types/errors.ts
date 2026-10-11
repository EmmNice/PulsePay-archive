export type PaymentErrorCode =
  | "AUTHENTICATION_ERROR"
  | "VALIDATION_ERROR"
  | "PROVIDER_UNAVAILABLE"
  | "TIMEOUT"
  | "DUPLICATE_TRANSACTION"
  | "INSUFFICIENT_FUNDS"
  | "UNSUPPORTED_OPERATION"
  | "PAYMENT_FAILED"
  | "INDETERMINATE_OUTCOME"
  | "NOT_FOUND";

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly provider: string;
  readonly retryable: boolean;
  readonly originalError?: unknown;

  constructor(opts: {
    code: PaymentErrorCode;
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

export class AuthenticationError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "AUTHENTICATION_ERROR", provider, message, retryable: false, originalError });
  }
}

export class ValidationError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "VALIDATION_ERROR", provider, message, retryable: false, originalError });
  }
}

export class ProviderUnavailableError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "PROVIDER_UNAVAILABLE", provider, message, retryable: true, originalError });
  }
}

export class TimeoutError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "TIMEOUT", provider, message, retryable: true, originalError });
  }
}

export class DuplicateTransactionError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "DUPLICATE_TRANSACTION", provider, message, retryable: false, originalError });
  }
}

export class InsufficientFundsError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "INSUFFICIENT_FUNDS", provider, message, retryable: false, originalError });
  }
}

export class UnsupportedOperationError extends PaymentError {
  constructor(provider: string, operation: string) {
    super({
      code: "UNSUPPORTED_OPERATION",
      provider,
      message: `Provider '${provider}' does not support operation: ${operation}`,
      retryable: false,
    });
  }
}

export class PaymentFailedError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "PAYMENT_FAILED", provider, message, retryable: false, originalError });
  }
}

export class IndeterminateOutcomeError extends PaymentError {
  constructor(provider: string, message: string, originalError?: unknown) {
    super({ code: "INDETERMINATE_OUTCOME", provider, message, retryable: false, originalError });
  }
}

export class NotFoundError extends PaymentError {
  constructor(provider: string, resource: string, originalError?: unknown) {
    super({
      code: "NOT_FOUND",
      provider,
      message: `${resource} not found`,
      retryable: false,
      originalError,
    });
  }
}

export function classifyProviderError(
  provider: string,
  err: unknown,
  operation: string,
): PaymentError {
  if (err instanceof PaymentError) return err;

  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();

  if (lower.includes("timeout") || lower.includes("aborted") || lower.includes("timed out")) {
    return new TimeoutError(provider, `${operation} timed out: ${message}`, err);
  }
  if (lower.includes("invalid key") || lower.includes("unauthorized") || lower.includes("401") || lower.includes("authentication")) {
    return new AuthenticationError(provider, `${operation} auth failure: ${message}`, err);
  }
  if (lower.includes("duplicate") || lower.includes("already exist") || lower.includes("idempotent")) {
    return new DuplicateTransactionError(provider, `${operation} duplicate: ${message}`, err);
  }
  if (lower.includes("insufficient") || lower.includes("balance")) {
    return new InsufficientFundsError(provider, `${operation} insufficient funds: ${message}`, err);
  }
  if (lower.includes("not found") || lower.includes("404")) {
    return new NotFoundError(provider, operation, err);
  }
  if (lower.includes("invalid") || lower.includes("validation") || lower.includes("400")) {
    return new ValidationError(provider, `${operation} validation failed: ${message}`, err);
  }

  return new ProviderUnavailableError(provider, `${operation} failed: ${message}`, err);
}
