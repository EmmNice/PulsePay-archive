export { PaymentService } from "./PaymentService.js";
export { PaymentProviderFactory } from "./PaymentProviderFactory.js";

export { paymentConfig, logPaymentProviderStatus } from "./config/PaymentConfig.js";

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

export type { IPaymentProvider, ProviderName } from "./types/IPaymentProvider.js";

export { PsbAdapter } from "./adapters/PsbAdapter.js";
export { SwervAdapter } from "./adapters/SwervAdapter.js";
export { FlutterwaveAdapter } from "./adapters/FlutterwaveAdapter.js";
