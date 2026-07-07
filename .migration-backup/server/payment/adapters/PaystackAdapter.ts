/**
 * PaystackAdapter — IPaymentProvider implementation backed by Paystack.
 *
 * Supported operations:
 *   - initializeCardPayment  (POST /transaction/initialize)
 *   - verifyCardPayment      (GET  /transaction/verify/:reference)
 *   - verifyNin              (POST /identity/verify — NIN slip)
 *   - checkProviderHealth    (GET  /bank)
 *
 * All other operations throw UnsupportedOperationError.
 */

import { paymentConfig } from "../config/PaymentConfig.js";
import {
  classifyProviderError,
  UnsupportedOperationError,
  AuthenticationError,
  ValidationError,
  ProviderUnavailableError,
  PaymentFailedError,
  TimeoutError,
} from "../types/errors.js";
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
} from "../types/dtos.js";

const PROVIDER = "paystack";

async function paystackRequest<T = unknown>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const { secretKey, baseUrl } = paymentConfig.paystack;
  if (!secretKey) {
    throw new AuthenticationError(PROVIDER, "PAYSTACK_SECRET_KEY is not configured");
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    paymentConfig.shared.requestTimeoutMs,
  );

  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderUnavailableError(
        PROVIDER,
        `Paystack non-JSON response (${res.status}): ${text.slice(0, 200)}`,
      );
    }

    if (res.status === 401) {
      throw new AuthenticationError(PROVIDER, data.message ?? "Unauthorized");
    }

    if (res.status === 422 || res.status === 400) {
      throw new ValidationError(PROVIDER, data.message ?? "Validation failed");
    }

    if (res.status >= 500) {
      throw new ProviderUnavailableError(
        PROVIDER,
        `Paystack server error (${res.status}): ${data.message ?? text.slice(0, 200)}`,
      );
    }

    // Paystack uses { status: true/false, message, data } envelope
    if (!data.status && data.message) {
      throw new PaymentFailedError(PROVIDER, data.message);
    }

    return (data.data ?? data) as T;
  } catch (err) {
    clearTimeout(timeoutId);
    if ((err as any)?.name === "AbortError") {
      throw new TimeoutError(
        PROVIDER,
        `Paystack ${method} ${path} timed out after ${paymentConfig.shared.requestTimeoutMs}ms`,
      );
    }
    // Re-throw already-classified errors
    if (
      err instanceof AuthenticationError ||
      err instanceof ValidationError ||
      err instanceof ProviderUnavailableError ||
      err instanceof PaymentFailedError ||
      err instanceof TimeoutError
    ) {
      throw err;
    }
    throw classifyProviderError(PROVIDER, err, `${method} ${path}`);
  }
}

// ── Adapter ───────────────────────────────────────────────────────────────────

export class PaystackAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = "paystack";

  // ── Card Payments ──────────────────────────────────────────────────────────

  async initializeCardPayment(params: {
    email: string;
    amountNgn: number;
    reference: string;
    callbackUrl: string;
    metadata?: Record<string, unknown>;
  }): Promise<CardPaymentInitDTO> {
    const { secretKey, publicKey } = paymentConfig.paystack;

    // Test / pre-integration mode — no real payment, just acknowledge
    if (!secretKey) {
      if (!paymentConfig.shared.allowTestMode) {
        throw new ProviderUnavailableError(
          PROVIDER,
          "Paystack is not configured. Set PAYSTACK_SECRET_KEY.",
        );
      }
      return {
        reference: params.reference,
        testMode: true,
        amount: params.amountNgn,
      };
    }

    const data = await paystackRequest<{
      authorization_url: string;
      access_code: string;
      reference: string;
    }>("POST", "/transaction/initialize", {
      email: params.email,
      amount: Math.round(params.amountNgn * 100), // NGN → kobo
      reference: params.reference,
      callback_url: params.callbackUrl,
      currency: "NGN",
      metadata: params.metadata ?? {},
    });

    return {
      reference: data.reference ?? params.reference,
      authorizationUrl: data.authorization_url,
      publicKey: publicKey || undefined,
      testMode: false,
      amount: params.amountNgn,
    };
  }

  async verifyCardPayment(reference: string): Promise<CardPaymentVerifyDTO> {
    const { secretKey } = paymentConfig.paystack;
    if (!secretKey) {
      throw new ProviderUnavailableError(PROVIDER, "PAYSTACK_SECRET_KEY not configured");
    }

    const data = await paystackRequest<{
      status: string;
      amount: number;
      currency: string;
      reference: string;
      customer: { email: string };
      metadata: Record<string, unknown>;
      channel: string;
    }>("GET", `/transaction/verify/${encodeURIComponent(reference)}`);

    if (data.status !== "success") {
      throw new PaymentFailedError(
        PROVIDER,
        `Transaction ${reference} status is '${data.status}', expected 'success'`,
      );
    }

    return {
      reference: data.reference,
      status: data.status === "success" ? "success" : data.status === "pending" ? "pending" : "failed",
      amount: data.amount / 100, // kobo → NGN
      currency: data.currency ?? "NGN",
      email: data.customer?.email ?? "",
      metadata: data.metadata,
      channel: data.channel,
    };
  }

  // ── NIN Verification (Paystack Identity API) ──────────────────────────────

  async verifyNin(nin: string): Promise<NinVerificationDTO> {
    const { secretKey } = paymentConfig.paystack;

    // Dev mode — Paystack not configured
    if (!secretKey) {
      console.warn("[PaystackAdapter] PAYSTACK_SECRET_KEY not configured — NIN dev-mode auto-approve");
      return { verified: true, message: "NIN verified (dev mode — Paystack not configured)" };
    }

    try {
      const data = await paystackRequest<{ status: string }>(
        "POST",
        "/identity/verify",
        { document_type: "nin_slip", document_number: nin },
      );
      const verified = data.status === "success" || (data as any).status === true;
      return {
        verified,
        message: verified ? "NIN verified successfully" : "NIN verification failed",
      };
    } catch (err) {
      if (err instanceof ValidationError || err instanceof PaymentFailedError) {
        return { verified: false, message: err.message };
      }
      throw classifyProviderError(PROVIDER, err, "verifyNin");
    }
  }

  // ── Virtual Accounts — NOT supported ──────────────────────────────────────

  async createVirtualAccount(_params: never): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualAccount");
  }

  async getVirtualAccount(_accountReference: string): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualAccount");
  }

  async verifyBvn(_params: never): Promise<BvnVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBvn");
  }

  async getBanks(_forceRefresh?: boolean): Promise<BankDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getBanks");
  }

  async verifyBankAccount(_accountNumber: string, _bankCode: string): Promise<BankAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBankAccount");
  }

  async disburseFunds(_params: never): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "disburseFunds");
  }

  async getDisbursementStatus(_reference: string): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getDisbursementStatus");
  }

  async verifyTransaction(_transactionReference: string): Promise<TransactionStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyTransaction");
  }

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

  async listMerchantTokens(_cardId: string): Promise<MerchantTokenDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listMerchantTokens");
  }

  async revokeMerchantToken(
    _cardId: string,
    _tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }> {
    throw new UnsupportedOperationError(PROVIDER, "revokeMerchantToken");
  }

  async processWebhook(
    _rawPayload: Record<string, unknown>,
    _signature: string,
  ): Promise<WebhookEventDTO> {
    throw new UnsupportedOperationError(PROVIDER, "processWebhook");
  }

  // ── Health ─────────────────────────────────────────────────────────────────

  async checkProviderHealth(): Promise<HealthCheckDTO> {
    if (!paymentConfig.paystack.enabled) {
      return { provider: PROVIDER, healthy: false, latencyMs: 0, message: "Paystack not configured" };
    }
    const start = Date.now();
    try {
      // Lightweight probe — fetch supported banks (free endpoint, no auth required)
      await paystackRequest("GET", "/bank?per_page=1");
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
