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

// 9PSB provisions exactly ONE wallet account per reference, so the fixture is a
// single flat account rather than the Monnify-era multi-bank list.
export const fixture_virtualAccount: VirtualAccountDTO = {
  accountReference: "PP-USER-abc123",
  accountNumber: "1100033670",
  bankCode: "120001",
  bankName: "9PSB",
  accountName: "PP / Jane Doe",
  currency: "NGN",
  customerEmail: "jane@example.com",
  customerName: "Jane Doe",
  status: "ACTIVE",
  banks: [
    { bankCode: "120001", bankName: "9PSB", accountNumber: "1100033670", accountName: "PP / Jane Doe" },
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
  paymentReference: "PP-PAY-001",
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

// Shaped like a 9PSB wallet_requery (TSQ) result — responseCode "00" => SUCCESS.
export const fixture_transactionStatus: TransactionStatusDTO = {
  transactionReference: "PP-XFER-1001",
  paymentReference: "A220301204023",
  status: "SUCCESS",
  amount: 10000,
  currency: "NGN",
  paymentMethod: "WALLET_TRANSFER",
  paidAt: "2024-01-15T10:30:00.000Z",
  meta: { responseCode: "00" },
};

// ── Card Payments ─────────────────────────────────────────────────────────────

export const fixture_cardPaymentInit: CardPaymentInitDTO = {
  reference: "PP-CARD-1700000000-abc12345-abcd1234",
  authorizationUrl: "https://checkout.flutterwave.com/v3/hosted/pay/flwlnk-test123",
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
  cardId: "the issuer-card-uuid-001",
  maskedNumber: "•••• •••• •••• 1234",
  expiryMonth: "12",
  expiryYear: "2028",
  cardType: "MASTERCARD",
  currency: "USD",
  balance: 50.00,
  status: "active",
  nameOnCard: "JANE DOE",
  providerRef: "the issuer-card-uuid-001",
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
  cardId: "the issuer-card-uuid-001",
  status: "frozen",
};

export const fixture_activeCard: CardStatusDTO = {
  cardId: "the issuer-card-uuid-001",
  status: "active",
};

// ── Customer ──────────────────────────────────────────────────────────────────

export const fixture_customer: CustomerDTO = {
  customerId: "the issuer-customer-001",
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

// Real Flutterwave `charge.completed` payload shape.
// Source: https://developer.flutterwave.com/v3.0/docs/webhooks
export const fixture_flutterwaveWebhookPayload = {
  event: "charge.completed",
  data: {
    id: 285959875,
    tx_ref: "PP-CARD-1700000000000-abc12345-deadbeef",
    flw_ref: "FLW-MOCK-9c1e0a1b2c3d4e5f",
    amount: 10000,
    currency: "NGN",
    charged_amount: 10000,
    app_fee: 140,
    merchant_fee: 0,
    processor_response: "Approved by Financial Institution",
    auth_model: "PIN",
    status: "successful",
    payment_type: "card",
    created_at: "2024-01-15T10:30:00.000Z",
    amount_settled: 9860,
    customer: { id: 1, name: "Jane Doe", email: "jane@example.com" },
    card: {
      first_6digits: "553188",
      last_4digits: "2950",
      issuer: "MASTERCARD GUARANTY TRUST BANK",
      country: "NG",
      type: "MASTERCARD",
      expiry: "09/32",
    },
    meta: { userId: "user_abc123", fundingType: "card" },
  },
};

export const fixture_flutterwaveWebhookEvent: WebhookEventDTO = {
  provider: "flutterwave",
  eventType: "charge.completed",
  reference: "PP-CARD-1700000000000-abc12345-deadbeef",
  amount: 10000,
  currency: "NGN",
  status: "successful",
  metadata: {
    providerTxId: "285959875",
    flwRef: "FLW-MOCK-9c1e0a1b2c3d4e5f",
  },
  rawPayload: fixture_flutterwaveWebhookPayload,
};

// ── Health ────────────────────────────────────────────────────────────────────

export const fixture_healthHealthy: HealthCheckDTO = {
  provider: "psb",
  healthy: true,
  latencyMs: 150,
};

export const fixture_healthUnhealthy: HealthCheckDTO = {
  provider: "psb",
  healthy: false,
  latencyMs: 30000,
  message: "Connection timed out",
};
