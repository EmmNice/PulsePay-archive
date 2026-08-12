/**
 * PsbAdapter — IPaymentProvider implementation backed by 9PSB WAAS.
 *
 * Routing (confirmed against "WALLET AS A SERVICE - BUEZ Final" Postman collection):
 *   getBanks               → GET  /api/v1/get_banks
 *   verifyBankAccount      → POST /api/v1/other_banks_enquiry
 *   disburseFunds          → POST /api/v1/wallet_other_banks  (PSB_BASE_URL — confirmed by 9PSB 2026-08-04, same host as everything else)
 *   getDisbursementStatus  → POST /api/v1/wallet_requery      (body: {transactionId})
 *   verifyTransaction      → POST /api/v1/wallet_requery
 *   checkProviderHealth    → POST /api/v1/authenticate (token check)
 *
 * Wallet lifecycle (sole virtual-account provider since Monnify's removal):
 *   createVirtualAccount   → POST /api/v1/open_wallet
 *   getVirtualAccount      → POST /api/v1/wallet_enquiry
 *
 * Identity:
 *   verifyBvn              → POST /api/v1/identity/initiate (FACIAL or OTP)
 *
 * All other IPaymentProvider operations throw UnsupportedOperationError.
 */

import * as psb from "../../psb-waas.js";
import { classifyProviderError, UnsupportedOperationError, ValidationError } from "../types/errors.js";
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

const PROVIDER: ProviderName = "psb" as ProviderName;

export class PsbAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = PROVIDER;

  // ── Wallet (open_wallet → maps to VirtualAccountDTO) ─────────────────────
  // 9PSB open_wallet creates a numbered wallet account (accountNumber returned).
  // We map it to VirtualAccountDTO so PaymentService can route transparently.

  async createVirtualAccount(params: {
    accountReference: string;
    accountName:      string;
    customerEmail:    string;
    customerName:     string;
    bvn?:             string;
    // Extended fields passed through metadata by PulsePay registration flow:
    dateOfBirth?:     string;
    gender?:          number;
    lastName?:        string;
    otherNames?:      string;
    phoneNo?:         string;
    placeOfBirth?:    string;
    address?:         string;
    nin?:             string;
    nextOfKinName?:   string;
    nextOfKinPhone?:  string;
  }): Promise<VirtualAccountDTO> {
    if (!params.bvn) {
      throw new (await import("../types/errors.js")).ValidationError(
        PROVIDER,
        "createVirtualAccount",
        "bvn is required for 9PSB wallet creation",
      );
    }
    try {
      const nameParts  = (params.customerName ?? "").split(" ");
      const lastName   = params.lastName   ?? nameParts.slice(-1)[0]  ?? "";
      const otherNames = params.otherNames ?? nameParts.slice(0, -1).join(" ") ?? "";

      const r = await psb.openWallet({
        bvn:                    params.bvn,
        dateOfBirth:            params.dateOfBirth ?? "",
        gender:                 params.gender      ?? 1,
        lastName,
        otherNames,
        phoneNo:                params.phoneNo     ?? "",
        transactionTrackingRef: params.accountReference,
        placeOfBirth:           params.placeOfBirth ?? "",
        address:                params.address      ?? "",
        nationalIdentityNo:     params.nin,
        nextOfKinName:          params.nextOfKinName,
        nextOfKinPhoneNo:       params.nextOfKinPhone,
        email:                  params.customerEmail,
      });

      return {
        accountReference:  params.accountReference,
        accountNumber:     r.accountNumber,
        bankCode:          "120001", // 9PSB bank code
        bankName:          "9PSB",
        customerName:      r.fullName || params.customerName,
        customerEmail:     params.customerEmail,
        accountName:       r.fullName || params.accountName,
        status:            "ACTIVE",
        createdAt:         new Date().toISOString(),
        meta:              { customerID: r.customerID, orderRef: r.orderRef },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "createVirtualAccount");
    }
  }

  async getVirtualAccount(accountReference: string): Promise<VirtualAccountDTO> {
    try {
      const r = await psb.walletEnquiry(accountReference);
      return {
        accountReference,
        accountNumber:    r.nuban  || r.number || accountReference,
        bankCode:         "120001",
        bankName:         "9PSB",
        customerName:     r.name   || `${r.firstName} ${r.lastName}`.trim(),
        customerEmail:    r.email  || "",
        accountName:      r.name   || "",
        status:           r.status || "ACTIVE",
        createdAt:        new Date().toISOString(),
        meta: {
          tier:             r.tier,
          ledgerBalance:    r.ledgerBalance,
          availableBalance: r.availableBalance,
          freezeStatus:     r.freezeStatus,
        },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getVirtualAccount");
    }
  }

  // ── Identity — BVN via identity/initiate (FACIAL mode) ───────────────────
  // Returns verified identity data immediately on SUCCESS, or PENDING for OTP.
  async verifyBvn(params: {
    bvn:         string;
    name:        string;
    dateOfBirth: string;
    mobileNo:    string;
  }): Promise<BvnVerificationDTO> {
    try {
      const ref = `BVN-${params.bvn}-${Date.now()}`;
      const r = await psb.identityInitiate({
        transactionRef: ref,
        bvn:            params.bvn,
        phoneNo:        params.mobileNo,
        type:           "OTP", // Use OTP — does not require a selfie photo
      });

      // OTP path: returns PENDING — verification is incomplete until OTP confirmed.
      // Callers that need full verification should use identityInitiate + identityVerifyOtp directly.
      const d = r.identityData;
      return {
        bvn:         params.bvn,
        firstName:   d?.firstName  ?? "",
        lastName:    d?.lastName   ?? "",
        dateOfBirth: d?.dateOfBirth ?? "",
        phoneNumber: d?.phoneNumber ?? params.mobileNo,
        verified:    r.status === "SUCCESS",
        status:      r.status,
        message:     r.message,
        meta:        { transactionRef: r.transactionRef, maskedPhone: r.maskedPhone },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBvn");
    }
  }

  /**
   * NIN verification — POST /api/v1/identity/initiate with the `nin` field.
   *
   * The 9PSB identity endpoint takes { transactionRef, phoneNo, type, nin }.
   * With type="OTP" a successful initiate returns PENDING plus a transactionRef
   * and masked phone; the caller completes it via identityVerifyOtp. We surface
   * that state honestly rather than pretending the NIN is already verified.
   */
  async verifyNin(
    nin: string,
    opts?: { phoneNo?: string; transactionRef?: string },
  ): Promise<NinVerificationDTO> {
    if (!opts?.phoneNo) {
      // Fail loudly instead of guessing a phone number — 9PSB requires it.
      throw new ValidationError(
        PROVIDER,
        "9PSB NIN verification requires the customer's phone number (opts.phoneNo)",
      );
    }

    const ref = opts.transactionRef ?? `PP-NIN-${Date.now()}`;
    try {
      const r = await psb.identityInitiate({
        transactionRef: ref,
        nin,
        phoneNo: opts.phoneNo,
        type: "OTP",
      });

      const d = r.identityData;
      return {
        verified: r.status === "SUCCESS",
        message: r.message,
        firstName: d?.firstName,
        lastName: d?.lastName,
        dateOfBirth: d?.dateOfBirth,
        phoneNumber: d?.phoneNumber ?? opts.phoneNo,
        status: r.status,
        meta: { transactionRef: r.transactionRef ?? ref, maskedPhone: r.maskedPhone },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyNin");
    }
  }

  // ── Banks ─────────────────────────────────────────────────────────────────
  async getBanks(forceRefresh?: boolean): Promise<BankDTO[]> {
    try {
      const banks = await psb.getBanks(forceRefresh);
      return banks.map((b) => ({ name: b.name, code: b.code }));
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getBanks");
    }
  }

  async verifyBankAccount(accountNumber: string, bankCode: string): Promise<BankAccountDTO> {
    try {
      const r = await psb.verifyOtherBankAccount(accountNumber, bankCode);
      return {
        accountNumber: r.accountNumber,
        accountName:   r.accountName,
        bankCode:      r.bankCode,
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBankAccount");
    }
  }

  // ── Disbursements ─────────────────────────────────────────────────────────
  async disburseFunds(params: {
    amount:                   number;
    reference:                string;
    narration:                string;
    destinationBankCode:      string;
    destinationAccountNumber: string;
    currency?:                string;
    sourceAccountNumber:      string;
    destinationAccountName?:  string;
    idempotencyKey?:          string;
  }): Promise<DisbursementDTO> {
    try {
      const r = await psb.walletToOtherBank({
        reference:                params.reference,
        amount:                   params.amount,
        narration:                params.narration,
        destinationAccountNumber: params.destinationAccountNumber,
        destinationBankCode:      params.destinationBankCode,
        destinationAccountName:   params.destinationAccountName,
        senderAccountNumber:      params.sourceAccountNumber,
        senderName:               "PulsePay",
      });
      return {
        reference:                params.reference,
        paymentReference:         params.reference,
        status:                   psb.mapDisbursementStatus(r.responseCode),
        amount:                   params.amount,
        fee:                      0,
        narration:                params.narration,
        destinationBankCode:      params.destinationBankCode,
        destinationAccountNumber: params.destinationAccountNumber,
        currency:                 params.currency ?? "NGN",
        createdAt:                new Date().toISOString(),
        meta:                     { responseCode: r.responseCode, raw: r.raw },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "disburseFunds");
    }
  }

  async getDisbursementStatus(reference: string): Promise<DisbursementDTO> {
    try {
      const r = await psb.walletRequery(reference);
      return {
        reference,
        paymentReference: r.reference || reference,
        status:           psb.mapDisbursementStatus(r.responseCode),
        amount:           0, // amount not returned by requery
        fee:              0,
        narration:        r.responseMessage,
        destinationBankCode:      "",
        destinationAccountNumber: "",
        currency:         "NGN",
        createdAt:        new Date().toISOString(),
        meta:             { responseCode: r.responseCode, raw: r.raw },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getDisbursementStatus");
    }
  }

  // ── Transaction Verification ──────────────────────────────────────────────
  async verifyTransaction(transactionReference: string): Promise<TransactionStatusDTO> {
    try {
      const r = await psb.walletRequery(transactionReference);
      return {
        transactionReference,
        status:          psb.mapDisbursementStatus(r.responseCode),
        amount:          0,
        currency:        "NGN",
        paymentMethod:   "WALLET_TRANSFER",
        paidAt:          new Date().toISOString(),
        meta:            { responseCode: r.responseCode, raw: r.raw },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyTransaction");
    }
  }

  // ── Card Payments — UNSUPPORTED ───────────────────────────────────────────
  async initializeCardPayment(): Promise<CardPaymentInitDTO> {
    throw new UnsupportedOperationError(PROVIDER, "initializeCardPayment");
  }
  async verifyCardPayment(): Promise<CardPaymentVerifyDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCardPayment");
  }

  // ── Virtual Cards — UNSUPPORTED ───────────────────────────────────────────
  async createVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualCard");
  }
  async getVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualCard");
  }
  async listVirtualCards(): Promise<VirtualCardDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listVirtualCards");
  }
  async freezeVirtualCard(): Promise<CardStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "freezeVirtualCard");
  }
  async unfreezeVirtualCard(): Promise<CardStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "unfreezeVirtualCard");
  }
  async terminateVirtualCard(): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateVirtualCard");
  }
  async fundVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "fundVirtualCard");
  }
  async withdrawFromVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "withdrawFromVirtualCard");
  }
  async getCardTransactions(): Promise<CardTransactionDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getCardTransactions");
  }

  // ── Customer Management — UNSUPPORTED ─────────────────────────────────────
  async createCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createCustomer");
  }
  async verifyCustomerAddress(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCustomerAddress");
  }
  async getCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getCustomer");
  }
  async terminateCustomerCards(): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateCustomerCards");
  }

  // ── Merchant Tokens — UNSUPPORTED ─────────────────────────────────────────
  async listMerchantTokens(): Promise<MerchantTokenDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listMerchantTokens");
  }
  async revokeMerchantToken(): Promise<{ success: boolean; merchantName: string }> {
    throw new UnsupportedOperationError(PROVIDER, "revokeMerchantToken");
  }

  // ── Webhooks — UNSUPPORTED (9PSB uses inbound notifications, not signed webhooks) ──
  async processWebhook(): Promise<WebhookEventDTO> {
    throw new UnsupportedOperationError(PROVIDER, "processWebhook");
  }

  // ── Health ────────────────────────────────────────────────────────────────
  async checkProviderHealth(): Promise<HealthCheckDTO> {
    if (!psb.psbWaasEnabled) {
      return { provider: PROVIDER, healthy: false, latencyMs: 0, message: "9PSB WAAS not configured" };
    }
    const start = Date.now();
    try {
      const r = await psb.testConnection();
      return { provider: PROVIDER, healthy: r.ok, latencyMs: Date.now() - start, message: r.message };
    } catch (err) {
      return {
        provider: PROVIDER,
        healthy:  false,
        latencyMs: Date.now() - start,
        message:  err instanceof Error ? err.message : String(err),
      };
    }
  }
}
