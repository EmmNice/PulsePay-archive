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
 *   verifyBvn              → POST /api/v1/get_wallet   (§16 — existence pre-check only)
 *   verifyNin              → UNSUPPORTED (no such endpoint; NIN rides along with
 *                            open_wallet / wallet_upgrade and is validated there)
 *
 * Inbound notifications:
 *   confirmInflow          → POST /api/v1/notification_requery (§15)
 *
 * All other IPaymentProvider operations throw UnsupportedOperationError.
 */

import * as psb from "../../psb-waas.js";
import { toPsbDateOfBirth, toPsbGender } from "../../psb-format.js";
import { classifyProviderError, UnsupportedOperationError, ValidationError } from "../types/errors.js";
import type { IPaymentProvider, ProviderName } from "../types/IPaymentProvider.js";
import type {
  VirtualAccountDTO,
  BvnVerificationDTO,
  NinVerificationDTO,
  WalletTierUpgradeDTO,
  WalletTierUpgradeDocuments,
  BankDTO,
  BankAccountDTO,
  DisbursementDTO,
  TransactionStatusDTO,
  TransactionQueryContext,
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
    /** ISO `yyyy-MM-dd` or `dd/MM/yyyy` — converted to 9PSB's dd/MM/yyyy here. */
    dateOfBirth?:     string;
    /** 9PSB code: 0 = Male, 1 = Female. */
    gender?:          number;
    /** Alternative to `gender`: "male" | "female" | "M" | "F". */
    genderLabel?:     string;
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

      // Format conversion happens HERE, at the provider boundary — the app
      // stores ISO dates and human-readable genders; 9PSB §3 wants dd/MM/yyyy
      // and 0=Male/1=Female. Both throw rather than guess, because a silently
      // wrong DOB or gender is a KYC data-integrity failure.
      const dateOfBirth = toPsbDateOfBirth(params.dateOfBirth ?? "");
      const gender = toPsbGender(params.gender ?? params.genderLabel);

      const r = await psb.openWallet({
        bvn:                    params.bvn,
        dateOfBirth,
        gender,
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

  // ── Identity — BVN pre-check via §16 GET WALLET BY BVN ───────────────────
  //
  // IMPORTANT: 9PSB WAAS has NO standalone identity-verification endpoint.
  // A prior session invented `/api/v1/identity/initiate` + `/verify-otp`;
  // neither exists in the official "WALLET AS A SERVICE (Version 3)" doc.
  //
  // What the real API actually gives us:
  //   §3  open_wallet   — validates the BVN/NIN implicitly. An invalid BVN
  //                       fails the call ("BVN Validation Not Successful",
  //                       doc §1 response-message #15). This is the REAL
  //                       verification step.
  //   §16 get_wallet    — looks up an existing wallet by BVN.
  //
  // So this method is a *pre-check*, not a verification: it reports whether a
  // 9PSB wallet already exists for the BVN. That prevents a duplicate-wallet
  // attempt (doc §1 response code 94 "Invalid Wallet Operation — trying to
  // open a wallet for a customer who already exists"). Authoritative BVN
  // validation happens in createVirtualAccount/open_wallet.
  async verifyBvn(params: {
    bvn:         string;
    name:        string;
    dateOfBirth: string;
    mobileNo:    string;
  }): Promise<BvnVerificationDTO> {
    try {
      const res = await psb.getWalletByBvn(params.bvn);
      const d: any = res?.data ?? {};
      const existingAccount = d.accountNumber ?? d.nuban ?? d.number ?? "";

      return {
        bvn:         params.bvn,
        firstName:   d.firstName ?? "",
        lastName:    d.lastName ?? "",
        dateOfBirth: d.dateOfBirth ?? "",
        phoneNumber: d.phoneNo ?? d.phoneNumber ?? params.mobileNo,
        // A wallet already existing proves 9PSB holds a validated record for
        // this BVN. Anything else is NOT a verification verdict.
        verified:    !!existingAccount,
        status:      existingAccount ? "SUCCESS" : "PENDING",
        message:     existingAccount
          ? "An existing 9PSB wallet was found for this BVN."
          : "No existing wallet. The BVN will be validated by 9PSB when the wallet is created.",
        meta: { existingAccountNumber: existingAccount || undefined, walletExists: !!existingAccount },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBvn");
    }
  }

  /**
   * NIN verification — NOT SUPPORTED as a standalone operation by 9PSB WAAS.
   *
   * Per the official doc, a NIN is supplied as part of §3 open_wallet
   * (`nationalIdentityNo` + `ninUserId`) or §6 wallet_upgrade (`nin`), and is
   * validated by 9PSB as part of THAT call. There is no lookup-only endpoint.
   *
   * Throwing here is deliberate: silently returning `verified: true` would be
   * a KYC control failure, and inventing an endpoint is what caused the bug
   * this replaces. Tier-2 upgrades must go through upgradeWalletTier().
   */
  async verifyNin(): Promise<NinVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyNin");
  }

  /**
   * §6a UPGRADE ACCOUNT — POST /api/v1/wallet_upgrade
   *
   * This is the REAL path to tier 2/3, and the only thing that may raise a
   * user's tier. The doc marks a large document bundle mandatory (userPhoto,
   * idCardFront, address parts, signature, utilityBill, nearestLandmark…), so
   * we validate the mandatory set up-front and return a precise FAILED result
   * rather than firing an incomplete request and surfacing an opaque provider
   * error. `proofOfAddressVerification` is additionally mandatory for tier 3.
   */
  async upgradeWalletTier(params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    accountName: string;
    phoneNumber: string;
    tier: "2" | "3";
    email: string;
    documents?: WalletTierUpgradeDocuments;
  }): Promise<WalletTierUpgradeDTO> {
    const d = params.documents ?? {};

    // Mandatory per doc §6a. Listed explicitly so the failure message tells the
    // caller exactly what to collect instead of a generic provider rejection.
    const required: Array<[string, unknown]> = [
      ["userPhoto", d.userPhoto],
      ["idType", d.idType],
      ["idNumber", d.idNumber],
      ["idIssueDate", d.idIssueDate],
      ["idCardFront", d.idCardFront],
      ["houseNumber", d.houseNumber],
      ["streetName", d.streetName],
      ["state", d.state],
      ["city", d.city],
      ["localGovernment", d.localGovernment],
      ["pep", d.pep],
      ["customerSignature", d.customerSignature],
      ["utilityBill", d.utilityBill],
      ["nearestLandmark", d.nearestLandmark],
    ];
    if (params.tier === "3") {
      required.push(["proofOfAddressVerification", d.proofOfAddressVerification]);
    }

    const missing = required.filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) {
      return {
        status: "FAILED",
        message: `Missing required document fields for a tier ${params.tier} upgrade: ${missing.join(", ")}`,
        meta: { missing },
      };
    }

    try {
      const res = await psb.walletUpgrade({
        accountNumber: params.accountNumber,
        bvn: params.bvn,
        nin: params.nin,
        accountName: params.accountName,
        // `channelType` is required by our client's param type; WAAS treats it
        // as the originating channel.
        channelType: "WAAS",
        phoneNumber: params.phoneNumber,
        tier: params.tier,
        email: params.email,
        userPhoto: d.userPhoto,
        idType: d.idType,
        idNumber: d.idNumber,
        idIssueDate: d.idIssueDate,
        idExpiryDate: d.idExpiryDate,
        idCardFront: d.idCardFront,
        idCardBack: d.idCardBack,
        houseNumber: d.houseNumber,
        streetName: d.streetName,
        state: d.state,
        city: d.city,
        localGovernment: d.localGovernment,
        pep: d.pep,
        customerSignature: d.customerSignature,
        utilityBill: d.utilityBill,
        nearestLandmark: d.nearestLandmark,
        placeOfBirth: d.placeOfBirth,
        proofOfAddressVerification: d.proofOfAddressVerification,
      });

      // §6a response: { message, data, status } where status is SUCCESS|FAILED.
      // An accepted-but-unreviewed upgrade surfaces later via the §9b webhook,
      // so treat a non-FAILED, non-SUCCESS reply as PENDING rather than success.
      const status = String(res?.status ?? "").toUpperCase();
      const normalized: "SUCCESS" | "PENDING" | "FAILED" =
        status === "SUCCESS" ? "SUCCESS" : status === "FAILED" ? "FAILED" : "PENDING";

      return {
        status: normalized,
        message: res?.message ?? "Upgrade request submitted",
        tier: params.tier,
        meta: { raw: res },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "upgradeWalletTier");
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

  /**
   * Build the §8 TSQ body. All five fields are mandatory per the doc, so a
   * missing one is a hard error here rather than an opaque 9PSB rejection.
   */
  private buildRequeryParams(
    reference: string,
    ctx: TransactionQueryContext | undefined,
    operation: string,
  ): psb.WalletRequeryParams {
    const accountNo = ctx?.accountNumber;
    const amount = ctx?.amount;
    if (!accountNo || amount === undefined || amount === null) {
      throw new ValidationError(
        PROVIDER,
        `${operation} requires ctx.accountNumber and ctx.amount — 9PSB §8 marks ` +
          `accountNo, amount, transactionType and transactionDate mandatory for a ` +
          `transaction status query (a reference alone is not a valid request).`,
      );
    }
    return {
      transactionId: reference,
      amount,
      transactionType: ctx?.transactionType ?? psb.PSB_TXN_TYPE_OTHER_BANKS,
      transactionDate: psb.toPsbApiDate(ctx?.transactionDate ?? new Date()),
      accountNo,
    };
  }

  async getDisbursementStatus(
    reference: string,
    ctx?: TransactionQueryContext,
  ): Promise<DisbursementDTO> {
    try {
      const r = await psb.walletRequery(
        this.buildRequeryParams(reference, ctx, "getDisbursementStatus"),
      );
      return {
        reference,
        paymentReference: r.reference || reference,
        status:           psb.mapDisbursementStatus(r.responseCode),
        // Echo back the amount we queried with — requery does not restate it.
        amount:           ctx?.amount ?? 0,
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
  async verifyTransaction(
    transactionReference: string,
    ctx?: TransactionQueryContext,
  ): Promise<TransactionStatusDTO> {
    try {
      const r = await psb.walletRequery(
        this.buildRequeryParams(transactionReference, ctx, "verifyTransaction"),
      );
      return {
        transactionReference,
        status:          psb.mapDisbursementStatus(r.responseCode),
        amount:          ctx?.amount ?? 0,
        currency:        "NGN",
        paymentMethod:   ctx?.transactionType ?? "WALLET_TRANSFER",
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
