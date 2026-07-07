/**
 * server/payment — Payment Abstraction Layer
 *
 * Public API surface. Import from here — never from individual adapter files.
 *
 * Quick reference:
 *   import { PaymentService } from "./payment/index.js";
 *   const result = await PaymentService.verifyBvn({ ... });
 *
 * For advanced use (overriding a provider in tests):
 *   import { PaymentProviderFactory } from "./payment/index.js";
 *   PaymentProviderFactory.override("monnify", myMockAdapter);
 */

// ── Core service & factory ────────────────────────────────────────────────────
export { PaymentService } from "./PaymentService.js";
export { PaymentProviderFactory } from "./PaymentProviderFactory.js";

// ── Configuration ─────────────────────────────────────────────────────────────
export { paymentConfig, logPaymentProviderStatus } from "./config/PaymentConfig.js";

// ── Error types ───────────────────────────────────────────────────────────────
export {
  PaymentError,
  AuthenticationError,
  ValidationError,
  ProviderUnavailableError,
  TimeoutError,
  DuplicateTransactionError,
  InsufficientFundsError,
  UnsupportedOperationError,
  PaymentFailedError,
  NotFoundError,
  classifyProviderError,
} from "./types/errors.js";

// ── DTOs ──────────────────────────────────────────────────────────────────────
export type {
  VirtualAccountDTO,
  BankAccountEntryDTO,
  BvnVerificationDTO,
  BvnMatchStatus,
  NinVerificationDTO,
  BankDTO,
  BankAccountDTO,
  DisbursementDTO,
  DisbursementStatus,
  TransactionStatusDTO,
  TransactionStatus,
  CardPaymentInitDTO,
  CardPaymentVerifyDTO,
  VirtualCardDTO,
  VirtualCardStatus,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  CustomerStatus,
  MerchantTokenDTO,
  MerchantTokenStatus,
  WebhookEventDTO,
  HealthCheckDTO,
} from "./types/dtos.js";

// ── Adapter types ─────────────────────────────────────────────────────────────
export type { IPaymentProvider, ProviderName } from "./types/IPaymentProvider.js";

// ── Adapter classes (needed only for custom provider registration) ─────────────
export { MonnifyAdapter } from "./adapters/MonnifyAdapter.js";
export { PaystackAdapter } from "./adapters/PaystackAdapter.js";
export { AllaweeAdapter } from "./adapters/AllaweeAdapter.js";
