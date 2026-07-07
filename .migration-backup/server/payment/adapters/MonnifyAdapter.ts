/**
 * MonnifyAdapter — IPaymentProvider implementation backed by Monnify.
 *
 * Responsibilities:
 *   - Translate IPaymentProvider calls → Monnify API calls (via server/monnify.ts)
 *   - Map Monnify response shapes → shared DTOs
 *   - Map Monnify errors → standardized PaymentError hierarchy
 *
 * Unsupported operations (card payments, virtual cards, customers) throw
 * UnsupportedOperationError so the PaymentService can route them elsewhere.
 */

import * as monnify from "../../monnify.js";
import { paymentConfig } from "../config/PaymentConfig.js";
import { classifyProviderError, UnsupportedOperationError, ProviderUnavailableError } from "../types/errors.js";
import type { IPaymentProvider, ProviderName } from "../types/IPaymentProvider.js";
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
  CardTransactionDTO,
  CustomerDTO,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
  BvnMatchStatus,
  DisbursementStatus,
} from "../types/dtos.js";
import crypto from "crypto";

const PROVIDER = "monnify";

// ── Mappers ───────────────────────────────────────────────────────────────────

function toVirtualAccountDTO(raw: monnify.MonnifyVirtualAccount): VirtualAccountDTO {
  return {
    accountReference: raw.accountReference,
    accountName: raw.accountName,
    currency: raw.currencyCode ?? "NGN",
    customerEmail: raw.customerEmail,
    customerName: raw.customerName,
    banks: (raw.accounts ?? []).map((b) => ({
      bankCode: b.bankCode,
      bankName: b.bankName,
      accountNumber: b.accountNumber,
      accountName: b.accountName,
    })),
  };
}

function toBvnDTO(raw: monnify.BvnMatchResult): BvnVerificationDTO {
  const isMatch =
    raw.matchStatus === "FULL_MATCH" || raw.matchStatus === "PARTIAL_MATCH";
  // Mask BVN — expose only last 4 digits (never log full BVN)
  const maskedBvn = raw.bvn
    ? `****${raw.bvn.slice(-4)}`
    : "****";
  return {
    bvn: maskedBvn,
    name: raw.name,
    mobile: raw.mobile,
    dateOfBirth: raw.dateOfBirth,
    matchStatus: raw.matchStatus as BvnMatchStatus,
    isMatch,
  };
}

function toDisbursementDTO(raw: monnify.DisbursementResult, params?: {
  destinationBankCode?: string;
  destinationAccountNumber?: string;
}): DisbursementDTO {
  return {
    reference: raw.transactionReference,
    paymentReference: raw.paymentReference,
    status: (raw.status ?? "PENDING") as DisbursementStatus,
    amount: raw.totalAmount ?? 0,
    fee: raw.totalFee ?? 0,
    narration: raw.disbursementDescription ?? "",
    destinationBankCode: params?.destinationBankCode ?? "",
    destinationAccountNumber: params?.destinationAccountNumber ?? "",
    currency: "NGN",
    createdAt: raw.createdOn ?? new Date().toISOString(),
  };
}

function toTransactionStatusDTO(raw: monnify.MonnifyTransactionStatus): TransactionStatusDTO {
  return {
    transactionReference: raw.transactionReference,
    paymentReference: raw.paymentReference,
    status: raw.paymentStatus as TransactionStatusDTO["status"],
    amountPaid: raw.amountPaid,
    settledAmount: raw.settledAmount,
    productReference: raw.product?.reference ?? "",
  };
}

// ── Webhook signature verification ───────────────────────────────────────────

function verifyMonnifySignature(
  rawPayload: Record<string, unknown>,
  signature: string,
): boolean {
  const secretKey = paymentConfig.monnify.secretKey;
  if (!secretKey) return false;

  // Monnify computes HMAC-SHA512 over the raw JSON string
  const body = JSON.stringify(rawPayload);
  const expected = crypto
    .createHmac("sha512", secretKey)
    .update(body)
    .digest("hex");

  return crypto.timingSafeEqual(
    Buffer.from(expected, "hex"),
    Buffer.from(signature, "hex"),
  );
}

// ── Adapter ───────────────────────────────────────────────────────────────────

export class MonnifyAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = "monnify";

  // ── Virtual Accounts ───────────────────────────────────────────────────────

  async createVirtualAccount(params: {
    accountReference: string;
    accountName: string;
    customerEmail: string;
    customerName: string;
    bvn?: string;
  }): Promise<VirtualAccountDTO> {
    try {
      const raw = await monnify.createVirtualAccount(params);
      return toVirtualAccountDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "createVirtualAccount");
    }
  }

  async getVirtualAccount(accountReference: string): Promise<VirtualAccountDTO> {
    try {
      const raw = await monnify.getVirtualAccount(accountReference);
      return toVirtualAccountDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getVirtualAccount");
    }
  }

  // ── Identity Verification ──────────────────────────────────────────────────

  async verifyBvn(params: {
    bvn: string;
    name: string;
    dateOfBirth: string;
    mobileNo: string;
  }): Promise<BvnVerificationDTO> {
    try {
      const raw = await monnify.verifyBvn(params);
      return toBvnDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBvn");
    }
  }

  async verifyNin(_nin: string): Promise<NinVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyNin");
  }

  // ── Banks ──────────────────────────────────────────────────────────────────

  async getBanks(forceRefresh = false): Promise<BankDTO[]> {
    try {
      const raw = await monnify.getBanks(forceRefresh);
      return raw.map((b) => ({
        name: b.name,
        code: b.code,
        ussdTemplate: b.ussdTemplate,
        baseUssdCode: b.baseUssdCode,
        transferUssdTemplate: b.transferUssdTemplate,
      }));
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getBanks");
    }
  }

  async verifyBankAccount(
    accountNumber: string,
    bankCode: string,
  ): Promise<BankAccountDTO> {
    try {
      return await monnify.verifyBankAccount(accountNumber, bankCode);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBankAccount");
    }
  }

  // ── Disbursements ──────────────────────────────────────────────────────────

  async disburseFunds(params: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    currency?: string;
    sourceAccountNumber: string;
    idempotencyKey?: string;
  }): Promise<DisbursementDTO> {
    try {
      const raw = await monnify.sendMoney(params);
      return toDisbursementDTO(raw, {
        destinationBankCode: params.destinationBankCode,
        destinationAccountNumber: params.destinationAccountNumber,
      });
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "disburseFunds");
    }
  }

  async getDisbursementStatus(reference: string): Promise<DisbursementDTO> {
    try {
      const raw = await monnify.getDisbursementStatus(reference);
      return toDisbursementDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getDisbursementStatus");
    }
  }

  // ── Transaction Verification ───────────────────────────────────────────────

  async verifyTransaction(transactionReference: string): Promise<TransactionStatusDTO> {
    try {
      const raw = await monnify.queryTransaction(transactionReference);
      return toTransactionStatusDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyTransaction");
    }
  }

  // ── Card Payments — NOT supported by Monnify ───────────────────────────────

  async initializeCardPayment(_params: never): Promise<CardPaymentInitDTO> {
    throw new UnsupportedOperationError(PROVIDER, "initializeCardPayment");
  }

  async verifyCardPayment(_reference: string): Promise<CardPaymentVerifyDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCardPayment");
  }

  // ── Virtual Cards — NOT supported by Monnify ──────────────────────────────

  async createVirtualCard(_params: never): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualCard");
  }

  async getVirtualCard(_cardId: string): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualCard");
  }

  async listVirtualCards(_userId: string): Promise<VirtualCardDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listVirtualCards");
  }

  async freezeVirtualCard(_cardId: string): Promise<CardStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "freezeVirtualCard");
  }

  async unfreezeVirtualCard(_cardId: string): Promise<CardStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "unfreezeVirtualCard");
  }

  async terminateVirtualCard(_cardId: string): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateVirtualCard");
  }

  async fundVirtualCard(_cardId: string, _amountUsd: number): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "fundVirtualCard");
  }

  async withdrawFromVirtualCard(_cardId: string, _amountUsd: number): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "withdrawFromVirtualCard");
  }

  async getCardTransactions(_cardId: string): Promise<CardTransactionDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getCardTransactions");
  }

  // ── Customer Management — NOT supported by Monnify ────────────────────────

  async createCustomer(_params: never): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createCustomer");
  }

  async verifyCustomerAddress(_params: never): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCustomerAddress");
  }

  async getCustomer(_customerId: string): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getCustomer");
  }

  async terminateCustomerCards(_customerId: string): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateCustomerCards");
  }

  // ── Merchant Tokens — NOT supported by Monnify ────────────────────────────

  async listMerchantTokens(_cardId: string): Promise<MerchantTokenDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listMerchantTokens");
  }

  async revokeMerchantToken(
    _cardId: string,
    _tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }> {
    throw new UnsupportedOperationError(PROVIDER, "revokeMerchantToken");
  }

  // ── Webhooks ───────────────────────────────────────────────────────────────

  async processWebhook(
    rawPayload: Record<string, unknown>,
    signature: string,
  ): Promise<WebhookEventDTO> {
    if (!verifyMonnifySignature(rawPayload, signature)) {
      throw new ProviderUnavailableError(
        PROVIDER,
        "Monnify webhook signature verification failed",
      );
    }

    const eventType = (rawPayload.eventType as string) ?? "UNKNOWN";
    const eventData = (rawPayload.eventData as Record<string, unknown>) ?? {};
    const product = (eventData.product as Record<string, unknown>) ?? {};
    const reference = (product.reference as string) ?? (eventData.transactionReference as string) ?? "";
    const rawAmount = eventData.amountPaid;
    const amount = rawAmount != null ? parseFloat(String(rawAmount)) || undefined : undefined;

    return {
      provider: PROVIDER,
      eventType,
      reference,
      amount,
      currency: "NGN",
      status: eventData.paymentStatus as string | undefined,
      metadata: { eventData },
      rawPayload,
    };
  }

  // ── Health ─────────────────────────────────────────────────────────────────

  async checkProviderHealth(): Promise<HealthCheckDTO> {
    if (!paymentConfig.monnify.enabled) {
      return { provider: PROVIDER, healthy: false, latencyMs: 0, message: "Monnify not configured" };
    }
    const start = Date.now();
    try {
      // Lightweight check — fetch bank list (cached after first call)
      await monnify.getBanks();
      return { provider: PROVIDER, healthy: true, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        provider: PROVIDER,
        healthy: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
