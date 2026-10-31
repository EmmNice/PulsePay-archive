export interface BankAccountEntryDTO {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export interface VirtualAccountDTO {
  accountReference: string;
  accountNumber: string;
  bankCode: string;
  bankName: string;
  accountName: string;
  customerName: string;
  customerEmail: string;
  currency?: string;
  status?: string;
  createdAt?: string;
  meta?: Record<string, unknown>;
  banks?: BankAccountEntryDTO[];
}

export type BvnMatchStatus = "FULL_MATCH" | "PARTIAL_MATCH" | "NO_MATCH";

export interface VerifiedIdentityDTO {
  validated: boolean;
  identityNo?: string;
  type?: "BVN" | "NIN";
  firstName?: string;
  lastName?: string;
  middleName?: string;
  dateOfBirth?: string;
  gender?: string;
  phoneNumber?: string;
  email?: string;
  address?: string;
  message?: string;
}

export interface BvnVerificationDTO {
  bvn: string;
  firstName?: string;
  lastName?: string;
  name?: string;
  mobile?: string;
  phoneNumber?: string;
  dateOfBirth?: string;
  matchStatus?: BvnMatchStatus;
  isMatch?: boolean;
  verified?: boolean;
  status?: "SUCCESS" | "PENDING" | "FAILED";
  message?: string;
  meta?: Record<string, unknown>;
}

export interface WalletTierUpgradeDTO {
  status: "SUCCESS" | "PENDING" | "FAILED";
  message: string;
  tier?: string;
  meta?: Record<string, unknown>;
}

export interface WalletTierUpgradeDocuments {
  userPhoto?: string;
  idType?: string;
  idNumber?: string;
  idIssueDate?: string;
  idExpiryDate?: string;
  idCardFront?: string;
  idCardBack?: string;
  houseNumber?: string;
  streetName?: string;
  state?: string;
  city?: string;
  localGovernment?: string;
  pep?: string;
  customerSignature?: string;
  utilityBill?: string;
  nearestLandmark?: string;
  placeOfBirth?: string;
  proofOfAddressVerification?: string;
}

export interface NinVerificationDTO {
  verified: boolean;
  message: string;
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string;
  phoneNumber?: string;
  status?: "SUCCESS" | "PENDING" | "FAILED";
  meta?: Record<string, unknown>;
}

export interface BankDTO {
  name: string;
  code: string;
  ussdTemplate?: string;
  baseUssdCode?: string;
  transferUssdTemplate?: string;
}

export interface BankAccountDTO {
  accountNumber: string;
  accountName: string;
  bankCode: string;
}

export type DisbursementStatus = "SUCCESS" | "PENDING" | "FAILED" | "PROCESSING";

export interface DisbursementDTO {
  reference: string;
  paymentReference: string;
  status: DisbursementStatus;
  amount: number;
  fee: number;
  narration: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  currency: string;
  createdAt: string;
  meta?: Record<string, unknown>;
}

export type TransactionStatus = "SUCCESS" | "PENDING" | "PROCESSING" | "FAILED";

export interface TransactionQueryContext {
  amount?: number;
  accountNumber?: string;
  transactionDate?: Date | string;
  transactionType?: string;
}

export interface TransactionStatusDTO {
  transactionReference: string;
  status: TransactionStatus;
  amount: number;
  currency: string;
  paymentMethod?: string;
  paidAt?: string;
  paymentReference?: string;
  settledAmount?: number;
  productReference?: string;
  meta?: Record<string, unknown>;
}

export interface CardPaymentInitDTO {
  reference: string;
  authorizationUrl?: string;
  publicKey?: string;
  testMode: boolean;
  amount: number;
}

export interface CardPaymentVerifyDTO {
  reference: string;
  status: "success" | "failed" | "pending";
  amount: number;
  /**
   * The most that may be credited: never more than the provider settled to us. Equal to
   * `amount` when the customer paid the processing fee on top.
   */
  creditableAmount?: number;
  /** The provider's processing fee on this charge, when it reports one. */
  providerFee?: number;
  currency: string;
  email: string;
  metadata?: Record<string, unknown>;
  channel?: string;
  savedCard?: {
    token: string;
    last4?: string;
    brand?: string;
    issuer?: string;
    expMonth?: string;
    expYear?: string;
  };
}

export type VirtualCardStatus = "active" | "frozen" | "terminated" | "pending";

export interface CardBillingAddress {
  street: string;
  postalCode: string;
  city?: string;
  state?: string;
  country?: string;
}

export interface VirtualCardDTO {
  cardId: string;
  maskedNumber: string;
  fullCardNumber?: string;
  cvv?: string;
  expiryMonth: string;
  expiryYear: string;
  cardType: string;
  currency: string;
  balance: number;
  status: VirtualCardStatus;
  nameOnCard: string;
  providerRef?: string;
  isMock: boolean;
  billingAddress?: CardBillingAddress;
}

export interface CardStatusDTO {
  cardId: string;
  status: VirtualCardStatus;
  confirmed?: boolean;
}

export interface CardFundingReceipt {
  card: VirtualCardDTO;
  providerTransactionId: string | null;
  providerReference: string | null;
  providerStatus: string | null;
}

export interface CardWithdrawalReceipt {
  card: VirtualCardDTO;
  providerTransactionId: string | null;
  providerReference: string | null;
}

export interface CardTransactionDTO {
  id: string;
  type: string;
  amount: number;
  currency: string;
  description: string;
  merchantName?: string;
  date: string;
  status: string;
  category?: string | null;
  reference?: string | null;
  providerTransactionId?: string | number | bigint | null;
}

export type CustomerStatus = "PENDING" | "PENDING_ADDRESS" | "APPROVED" | "FAILED" | "ACTIVE";

export interface CustomerDTO {
  customerId: string;
  firstName: string;
  lastName: string;
  email: string;
  status: CustomerStatus;
  cardEligible?: boolean;
  providerTier?: string;
  /**
   * Set when the customer record was created but the identity (KYC) submission that follows was
   * rejected. The caller must treat registration as unfinished and submit KYC again.
   */
  kycError?: string;
}

/** Verified fields used only for an optional, exact provider-customer reconciliation lookup. */
export interface CustomerExactMatchLookup {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

export interface VerifiedKycProfile {
  tier: number;
  firstName: string;
  lastName: string;
  middleName?: string;
  email: string;
  phone: string;
  dateOfBirth?: string;
  gender?: string;
  placeOfBirth?: string;
  country?: string;
  bvn?: string;
  documentType?: string;
  documentNumber?: string;
  /** Short-lived URLs to the ID document image and passport photograph, when PulsePay holds them. */
  documentImageUrl?: string;
  passportPhotoUrl?: string;
  address?: {
    street: string;
    city: string;
    state: string;
    lga?: string;
    postalCode?: string;
    country: string;
  };
}

export type MerchantTokenStatus = "active" | "paused" | "revoked";

export interface MerchantTokenDTO {
  id: string;
  merchantName: string;
  merchantId: string;
  category: string;
  lastChargeDate?: string;
  lastChargeAmount?: number;
  currency: string;
  status: MerchantTokenStatus;
  createdAt?: string;
}

export interface WebhookEventDTO {
  provider: string;
  eventType: string;
  reference: string;
  amount?: number;
  currency?: string;
  status?: string;
  metadata?: Record<string, unknown>;
  rawPayload: Record<string, unknown>;
}

export interface HealthCheckDTO {
  provider: string;
  healthy: boolean;
  latencyMs: number;
  message?: string;
}
