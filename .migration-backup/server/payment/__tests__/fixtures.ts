/**
 * Test fixtures — canonical DTO values used across the test suite.
 * Import from here to ensure consistency and avoid magic literals.
 */

import type {
  VirtualAccountDTO,
  BvnVerificationDTO,
  NinVerificationDTO,
  BankDTO,
  BankAccountDTO,
  DisbursementDTO,
  TransactionStatusDTO,
  CardPaymentInitDTO,
  CardPaymentVerifyDTO,
  VirtualCardDTO,
  CardStatusDTO,
  CustomerDTO,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
} from "../types/dtos.js";

// ── Virtual Accounts ──────────────────────────────────────────────────────────

export const fixture_virtualAccount: VirtualAccountDTO = {
  accountReference: "PP-USER-abc123",
  accountName: "PP / Jane Doe",
  currency: "NGN",
  customerEmail: "jane@example.com",
  customerName: "Jane Doe",
  banks: [
    { bankCode: "035", bankName: "Wema Bank", accountNumber: "9900000001", accountName: "PP / Jane Doe" },
    { bankCode: "058", bankName: "Guaranty Trust Bank", accountNumber: "0200000001", accountName: "PP / Jane Doe" },
  ],
};

// ── BVN ───────────────────────────────────────────────────────────────────────

export const fixture_bvnVerification: BvnVerificationDTO = {
  bvn: "****1234",
  name: "JANE DOE",
  mobile: "0803***1234",
  dateOfBirth: "1990-01-15",
  matchStatus: "FULL_MATCH",
  isMatch: true,
};

export const fixture_bvnPartialMatch: BvnVerificationDTO = {
  ...fixture_bvnVerification,
  matchStatus: "PARTIAL_MATCH",
  isMatch: true,
};

export const fixture_bvnNoMatch: BvnVerificationDTO = {
  ...fixture_bvnVerification,
  matchStatus: "NO_MATCH",
  isMatch: false,
};

// ── NIN ───────────────────────────────────────────────────────────────────────

export const fixture_ninVerified: NinVerificationDTO = {
  verified: true,
  message: "NIN verified successfully",
};

export const fixture_ninFailed: NinVerificationDTO = {
  verified: false,
  message: "NIN verification failed",
};

// ── Banks ─────────────────────────────────────────────────────────────────────

export const fixture_banks: BankDTO[] = [
  { name: "Guaranty Trust Bank", code: "058" },
  { name: "United Bank for Africa", code: "033" },
  { name: "Wema Bank", code: "035" },
];

export const fixture_bankAccount: BankAccountDTO = {
  accountNumber: "0123456789",
  accountName: "JOHN A DOE",
  bankCode: "058",
};

// ── Disbursements ─────────────────────────────────────────────────────────────

export const fixture_disbursement: DisbursementDTO = {
  reference: "PP-WD-1700000000-abcd1234",
  paymentReference: "MNFY-PAY-001",
  status: "SUCCESS",
  amount: 50000,
  fee: 25,
  narration: "PulsePay withdrawal",
  destinationBankCode: "058",
  destinationAccountNumber: "0123456789",
  currency: "NGN",
  createdAt: "2024-01-15T10:30:00.000Z",
};

export const fixture_disbursementPending: DisbursementDTO = {
  ...fixture_disbursement,
  status: "PENDING",
};

// ── Transaction Status ────────────────────────────────────────────────────────

export const fixture_transactionStatus: TransactionStatusDTO = {
  transactionReference: "MNFY-TRX-001",
  paymentReference: "PP-USER-abc123-MNFY-TRX-001",
  status: "PAID",
  amountPaid: 10000,
  settledAmount: 9965,
  productReference: "PP-USER-abc123",
};

// ── Card Payments ─────────────────────────────────────────────────────────────

export const fixture_cardPaymentInit: CardPaymentInitDTO = {
  reference: "PP-CARD-1700000000-abc12345-abcd1234",
  authorizationUrl: "https://checkout.paystack.com/test123",
  publicKey: "pk_test_abc123",
  testMode: false,
  amount: 5000,
};

export const fixture_cardPaymentInitTestMode: CardPaymentInitDTO = {
  reference: "PP-CARD-1700000000-abc12345-abcd1234",
  testMode: true,
  amount: 5000,
};

export const fixture_cardPaymentVerify: CardPaymentVerifyDTO = {
  reference: "PP-CARD-1700000000-abc12345-abcd1234",
  status: "success",
  amount: 5000,
  currency: "NGN",
  email: "jane@example.com",
  channel: "card",
};

// ── Virtual Cards ─────────────────────────────────────────────────────────────

export const fixture_usdVirtualCard: VirtualCardDTO = {
  cardId: "allawee-card-uuid-001",
  maskedNumber: "•••• •••• •••• 1234",
  expiryMonth: "12",
  expiryYear: "2028",
  cardType: "MASTERCARD",
  currency: "USD",
  balance: 50.00,
  status: "active",
  nameOnCard: "JANE DOE",
  providerRef: "allawee-card-uuid-001",
  isMock: false,
};

export const fixture_mockUsdCard: VirtualCardDTO = {
  cardId: "MOCK-USD-1700000000-abc12",
  maskedNumber: "•••• •••• •••• 4321",
  fullCardNumber: "5412xxxxxxxxxxxx4321",
  cvv: "123",
  expiryMonth: "12",
  expiryYear: "2028",
  cardType: "MASTERCARD",
  currency: "USD",
  balance: 0,
  status: "active",
  nameOnCard: "JANE DOE",
  providerRef: "MOCK-USD-1700000000-abc12",
  isMock: true,
};

export const fixture_frozenCard: CardStatusDTO = {
  cardId: "allawee-card-uuid-001",
  status: "frozen",
};

export const fixture_activeCard: CardStatusDTO = {
  cardId: "allawee-card-uuid-001",
  status: "active",
};

// ── Customer ──────────────────────────────────────────────────────────────────

export const fixture_customer: CustomerDTO = {
  customerId: "allawee-customer-001",
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  status: "APPROVED",
};

export const fixture_pendingCustomer: CustomerDTO = {
  ...fixture_customer,
  status: "PENDING",
};

// ── Merchant Tokens ───────────────────────────────────────────────────────────

export const fixture_merchantTokens: MerchantTokenDTO[] = [
  {
    id: "tok_netflix_001",
    merchantName: "Netflix",
    merchantId: "netflix.com",
    category: "Entertainment",
    lastChargeDate: "2024-01-10T00:00:00.000Z",
    lastChargeAmount: 7.99,
    currency: "USD",
    status: "active",
    createdAt: "2023-10-15T00:00:00.000Z",
  },
];

// ── Webhooks ──────────────────────────────────────────────────────────────────

export const fixture_monnifyWebhookPayload = {
  eventType: "SUCCESSFUL_TRANSACTION",
  eventData: {
    product: { reference: "PP-USER-abc123", type: "RESERVED_ACCOUNT" },
    transactionReference: "MNFY-TRX-001",
    paymentReference: "PP-USER-abc123-MNFY-TRX-001",
    amountPaid: "10000.00",
    totalPayable: "10000.00",
    settlementAmount: "9965.00",
    paidOn: "2024-01-15T10:30:00.000+0000",
    paymentStatus: "PAID",
    paymentDescription: "wallet funding",
    transactionHash: "abc123def456",
    currency: "NGN",
    paymentMethod: "ACCOUNT_TRANSFER",
    customer: { email: "jane@example.com", name: "Jane Doe" },
    metaData: {},
  },
};

export const fixture_monnifyWebhookEvent: WebhookEventDTO = {
  provider: "monnify",
  eventType: "SUCCESSFUL_TRANSACTION",
  reference: "PP-USER-abc123",
  amount: 10000,
  currency: "NGN",
  status: "PAID",
  metadata: { eventData: fixture_monnifyWebhookPayload.eventData },
  rawPayload: fixture_monnifyWebhookPayload,
};

// ── Health ────────────────────────────────────────────────────────────────────

export const fixture_healthHealthy: HealthCheckDTO = {
  provider: "monnify",
  healthy: true,
  latencyMs: 150,
};

export const fixture_healthUnhealthy: HealthCheckDTO = {
  provider: "monnify",
  healthy: false,
  latencyMs: 30000,
  message: "Connection timed out",
};
