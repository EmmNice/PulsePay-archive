/**
 * Shared Data Transfer Objects (DTOs)
 *
 * All adapters return these standardized types. Business logic must depend only
 * on DTOs, never on raw provider response shapes.
 *
 * Security rules:
 *   - BVN, NIN, CVV, and full card PANs must never appear in logs.
 *   - Masked PAN (last-4) is safe to log.
 *   - DTOs intentionally do NOT expose full PAN or raw CVV except where
 *     strictly required (e.g. freshly-issued card reveal — handled separately).
 */

// ── Virtual Accounts ──────────────────────────────────────────────────────────

export interface BankAccountEntryDTO {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export interface VirtualAccountDTO {
  accountReference: string;
  accountName: string;
  currency: string;
  customerEmail: string;
  customerName: string;
  banks: BankAccountEntryDTO[];
}

// ── Identity Verification ─────────────────────────────────────────────────────

export type BvnMatchStatus = "FULL_MATCH" | "PARTIAL_MATCH" | "NO_MATCH";

export interface BvnVerificationDTO {
  bvn: string;           // Masked: "****1234"
  name: string;
  mobile: string;        // Masked: "0803***1234"
  dateOfBirth: string;
  matchStatus: BvnMatchStatus;
  isMatch: boolean;      // true when FULL_MATCH or PARTIAL_MATCH
}

export interface NinVerificationDTO {
  verified: boolean;
  message: string;
}

// ── Banks & Account Name Lookup ───────────────────────────────────────────────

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

// ── Disbursements ─────────────────────────────────────────────────────────────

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
}

// ── Transaction Status ────────────────────────────────────────────────────────

export type TransactionStatus = "PAID" | "PENDING" | "FAILED" | "OVERPAID" | "PARTIALLY_PAID";

export interface TransactionStatusDTO {
  transactionReference: string;
  paymentReference: string;
  status: TransactionStatus;
  amountPaid: number;
  settledAmount: number;
  productReference: string;
}

// ── Card Payments (Paystack / ATM / Debit Card) ───────────────────────────────

export interface CardPaymentInitDTO {
  reference: string;
  authorizationUrl?: string; // undefined in testMode
  publicKey?: string;
  testMode: boolean;
  amount: number;
}

export interface CardPaymentVerifyDTO {
  reference: string;
  status: "success" | "failed" | "pending";
  amount: number;           // in Naira (converted from kobo internally)
  currency: string;
  email: string;
  metadata?: Record<string, unknown>;
  channel?: string;         // card | bank | ussd | qr | mobile_money | bank_transfer
}

// ── Virtual Cards ─────────────────────────────────────────────────────────────

export type VirtualCardStatus = "active" | "frozen" | "terminated" | "pending";

export interface VirtualCardDTO {
  cardId: string;
  maskedNumber: string;     // •••• •••• •••• 1234 — safe to log
  fullCardNumber?: string;  // only present on initial issuance for mock cards
  cvv?: string;             // only present on initial issuance for mock cards
  expiryMonth: string;
  expiryYear: string;
  cardType: string;         // VISA | MASTERCARD | VERVE
  currency: string;
  balance: number;
  status: VirtualCardStatus;
  nameOnCard: string;
  providerRef?: string;
  isMock: boolean;
}

export interface CardStatusDTO {
  cardId: string;
  status: VirtualCardStatus;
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
}

// ── Customer / KYC ────────────────────────────────────────────────────────────

export type CustomerStatus = "PENDING" | "PENDING_ADDRESS" | "APPROVED" | "FAILED" | "ACTIVE";

export interface CustomerDTO {
  customerId: string;
  firstName: string;
  lastName: string;
  email: string;
  status: CustomerStatus;
}

// ── Merchant Tokens (subscriptions stored on card) ───────────────────────────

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

// ── Webhooks ──────────────────────────────────────────────────────────────────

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

// ── Health ────────────────────────────────────────────────────────────────────

export interface HealthCheckDTO {
  provider: string;
  healthy: boolean;
  latencyMs: number;
  message?: string;
}
