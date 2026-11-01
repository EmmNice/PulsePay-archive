/**
 * IPaymentProvider implementation backed by 9PSB WAAS.
 *
 * Routing (confirmed against "WALLET AS A SERVICE - BUEZ Final" Postman collection):
 *   getBanks               → GET  /api/v1/get_banks
 *   verifyBankAccount      → POST /api/v1/other_banks_enquiry
 *   disburseFunds          → POST /api/v1/wallet_other_banks  (same PSB_BASE_URL host)
 *   getDisbursementStatus  → POST /api/v1/wallet_requery      (body: {transactionId})
 *   verifyTransaction      → POST /api/v1/wallet_requery
 *   checkProviderHealth    → POST /api/v1/authenticate (token check)
 *
 * Wallet lifecycle (sole virtual-account provider since Monnify's removal):
 *   createVirtualAccount   → POST /api/v1/open_wallet
 *   getVirtualAccount      → POST /api/v1/wallet_enquiry
 *
 * Identity:
 *   verifyBvn              → POST /api/v1/identity/initiate with `bvn` (OTP, or
 *                            FACIAL when a selfie is supplied).
 *   verifyNin              → POST /api/v1/identity/initiate with `nin`. 9PSB say
 *                            standalone NIN verification is unavailable in sandbox,
 *                            so no customer route calls it; Tier 2 uses §6a wallet_upgrade.
 *
 * Inbound notifications:
 *   confirmInflow          → POST /api/v1/notification_requery (§15)
 *
 * All other IPaymentProvider operations throw UnsupportedOperationError.
 */

import * as psb from "../../psb-waas.js";
import { toPsbDateOfBirth, toPsbGender, toPsbIdDate } from "../../psb-format.js";
import { upgradeApprovalStatus } from "../../psb-upgrade-approval.js";
import {
  KYC_ID_TYPES,
  DEFAULT_KYC_ID_TYPE,
  isKycIdTypeCode,
  listKycIdTypes,
} from "../../kyc-id-types.js";
// 9PSB's per-image base64 limit, shared with the clients via the Tier 2 package.
import { PSB_IMAGE_MAX_BASE64_CHARS, base64CharLength } from "@workspace/kyc-tier2";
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
  CardFundingReceipt,
  CardWithdrawalReceipt,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  VerifiedKycProfile,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
} from "../types/dtos.js";

const PROVIDER: ProviderName = "psb" as ProviderName;

/**
 * What an `identity/initiate` answer proves about the customer.
 * FACIAL succeeds only with an explicit `validated: true`. OTP `SUCCESS` becomes `PENDING`,
 * since only the code (via identity/verify-otp) proves the person holds the BVN phone.
 * Other statuses pass through.
 */
export function bvnInitiateOutcome(
  requested: "OTP" | "FACIAL",
  status: "SUCCESS" | "PENDING" | "FAILED",
  validated: boolean | undefined,
): "SUCCESS" | "PENDING" | "FAILED" {
  if (status !== "SUCCESS") return status;
  if (requested === "OTP") return "PENDING";
  return validated === true ? "SUCCESS" : "FAILED";
}

export class PsbAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = PROVIDER;

  /**
   * 9PSB has no card-issuance API, so merchant tokens are unsupported. Declared explicitly
   * because `undefined` makes the product offer the feature.
   */
  readonly supportsMerchantTokens = false;

  // 9PSB open_wallet creates a numbered wallet, mapped to VirtualAccountDTO for PaymentService.

  async createVirtualAccount(params: {
    accountReference: string;
    accountName:      string;
    customerEmail:    string;
    customerName:     string;
    bvn?:             string;
    // Extended fields passed through metadata by PulsePay registration flow:
    /** ISO `yyyy-MM-dd`, `yyyy/MM/dd`, or legacy `dd/MM/yyyy`; converted to 9PSB's `dd/MM/yyyy` here. */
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

      // Convert to 9PSB's `DD/MM/YYYY` and 0=Male/1=Female at the boundary. Both throw
      // rather than guess, because a wrong DOB or gender is a KYC data error.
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

  // POST /api/v1/identity/initiate. It is in 9PSB's Postman collection, not the v3.0 PDF.
  // OTP mode returns PENDING with a maskedPhone: treat it as unverified until
  // completeIdentityOtp() succeeds. Upgrading on PENDING breaks KYC controls.
  async verifyBvn(params: {
    bvn:         string;
    name:        string;
    dateOfBirth: string;
    mobileNo:    string;
    /** Base64 selfie. When supplied we use FACIAL, which resolves synchronously. */
    image?:      string;
    transactionRef?: string;
  }): Promise<BvnVerificationDTO> {
    try {
      const ref = params.transactionRef ?? `PB${Date.now().toString(36).slice(-8)}`;
      const r = await psb.identityInitiate({
        transactionRef: ref,
        bvn:            params.bvn,
        phoneNo:        params.mobileNo,
        // FACIAL needs a selfie; without one, OTP is the only usable mode.
        type:           params.image ? "FACIAL" : "OTP",
        image:          params.image,
      });

      const d = r.identityData;
      const status = bvnInitiateOutcome(params.image ? "FACIAL" : "OTP", r.status, d?.validated);
      return {
        bvn:         params.bvn,
        firstName:   d?.firstName ?? "",
        lastName:    d?.lastName ?? "",
        dateOfBirth: d?.dateOfBirth ?? "",
        phoneNumber: d?.phoneNumber ?? params.mobileNo,
        verified:    status === "SUCCESS",
        status,
        message:     r.message,
        meta: {
          transactionRef: r.transactionRef ?? ref,
          maskedPhone:    r.maskedPhone,
          responseCode:   r.responseCode,
          identityType:   d?.type,
          gender:         d?.gender,
          address:        d?.address,
          // For the Identity Vault: the number 9PSB verified and the rest of its profile.
          identityNo:     d?.identityNo,
          middleName:     d?.middleName,
          email:          d?.email,
          // Exactly what 9PSB returned. `phoneNumber` above falls back to the submitted number,
          // which must not be recorded as provider-verified.
          providerProfile: d
            ? { firstName: d.firstName, lastName: d.lastName, middleName: d.middleName, dateOfBirth: d.dateOfBirth,
                gender: d.gender, phoneNumber: d.phoneNumber, email: d.email, address: d.address }
            : null,
        },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBvn");
    }
  }

  /**
   * NIN verification on the same endpoint, with `nin` instead of `bvn`.
   * 9PSB requires the customer's phone number.
   */
  async verifyNin(
    nin: string,
    opts?: { phoneNo?: string; transactionRef?: string; image?: string },
  ): Promise<NinVerificationDTO> {
    if (!opts?.phoneNo) {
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
        type: opts.image ? "FACIAL" : "OTP",
        image: opts.image,
      });

      const d = r.identityData;
      return {
        verified: r.status === "SUCCESS" && (d?.validated ?? true),
        message: r.message,
        firstName: d?.firstName,
        lastName: d?.lastName,
        dateOfBirth: d?.dateOfBirth,
        phoneNumber: d?.phoneNumber ?? opts.phoneNo,
        status: r.status,
        meta: {
          transactionRef: r.transactionRef ?? ref,
          maskedPhone: r.maskedPhone,
          responseCode: r.responseCode,
          identityType: d?.type,
        },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyNin");
    }
  }

  /**
   * Complete the OTP leg of an identity verification.
   * POST /api/v1/identity/verify-otp. Only a SUCCESS here proves identity.
   */
  async completeIdentityOtp(
    transactionRef: string,
    otp: string,
  ): Promise<{ verified: boolean; message: string; responseCode?: string; identity?: psb.IdentityData }> {
    try {
      const r = await psb.identityVerifyOtp(transactionRef, otp);
      return {
        verified: r.status === "SUCCESS" && (r.identityData?.validated ?? true),
        message: r.message,
        responseCode: r.responseCode,
        identity: r.identityData,
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "completeIdentityOtp");
    }
  }

  /**
   * Upgrade a wallet to tier 2 or 3 via §6a POST /api/v1/wallet_upgrade, the only path that raises a tier.
   * Mandatory documents are validated locally so failures name the field; tier 3 also needs
   * `proofOfAddressVerification`.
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

    /*
     * idType is a numeric code (WaaS v3.1 §6a): 1 NIN (recommended by 9PSB), 2 Driver's Licence,
     * 3 Voter's Card, 4 International Passport. 9PSB rejects labels with a generic error, so
     * validate locally.
     */
    // Codes come from `kyc-id-types.ts`, the single source of truth.
    const idType = String(d.idType ?? DEFAULT_KYC_ID_TYPE).trim();
    if (!isKycIdTypeCode(idType)) {
      return {
        status: "FAILED",
        message:
          `idType must be one of ${listKycIdTypes()
            .map((t) => `${t.code} (${t.label})`)
            .join(", ")} — received "${d.idType}".`,
        meta: { field: "idType", received: d.idType, allowed: Object.keys(KYC_ID_TYPES) },
      };
    }

    // Mandatory per §6a, listed so the failure message names what is missing.
    const required: Array<[string, unknown]> = [
      ["userPhoto", d.userPhoto],
      ["idNumber", d.idNumber],
      ["idIssueDate", d.idIssueDate],
      ["idCardFront", d.idCardFront],
      // Mandatory on the JSON endpoint (§6a); optional only on multipart §6b.
      ["idCardBack", d.idCardBack],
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
    // idExpiryDate is mandatory except for NIN, which does not expire (§6a).
    if (KYC_ID_TYPES[idType].requiresExpiry) {
      required.push(["idExpiryDate", d.idExpiryDate]);
    }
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

    /*
     * 9PSB cap each base64 image at 100,000 characters. Their rejection does not name the
     * field, so name each oversized image here.
     */
    const oversized = (
      [
        ["userPhoto", d.userPhoto],
        ["idCardFront", d.idCardFront],
        ["idCardBack", d.idCardBack],
        ["customerSignature", d.customerSignature],
        ["utilityBill", d.utilityBill],
        ["proofOfAddressVerification", d.proofOfAddressVerification],
      ] as Array<[string, unknown]>
    )
      .filter(([, v]) => typeof v === "string" && v !== "")
      .map(([field, v]) => ({ field, chars: base64CharLength(String(v)) }))
      .filter((x) => x.chars > PSB_IMAGE_MAX_BASE64_CHARS);

    if (oversized.length) {
      return {
        status: "FAILED",
        message:
          `These images exceed 9PSB's ${PSB_IMAGE_MAX_BASE64_CHARS.toLocaleString("en-US")}-character ` +
          `base64 limit and would be rejected: ` +
          oversized
            .map((x) => `${x.field} (${x.chars.toLocaleString("en-US")} chars)`)
            .join(", ") +
          `. Retake or re-compress them at a lower resolution.`,
        meta: { field: "images", limit: PSB_IMAGE_MAX_BASE64_CHARS, oversized },
      };
    }

    // Normalise document dates (`toPsbIdDate`) so a malformed date fails here, naming the field.
    let idIssueDate: string;
    let idExpiryDate: string | undefined;
    try {
      idIssueDate = toPsbIdDate(d.idIssueDate, "idIssueDate");
      idExpiryDate = d.idExpiryDate ? toPsbIdDate(d.idExpiryDate, "idExpiryDate") : undefined;
    } catch (e: any) {
      return {
        status: "FAILED",
        message: e?.message ?? "An identity document date could not be read.",
        meta: { field: e?.message?.startsWith("idExpiryDate") ? "idExpiryDate" : "idIssueDate" },
      };
    }

    try {
      const res = await psb.walletUpgrade({
        accountNumber: params.accountNumber,
        bvn: params.bvn,
        nin: params.nin,
        accountName: params.accountName,
        // `channelType` is part of the provider's contract. 9PSB's wallet Upgrade request
        // lists it (docs/9psb-waas.postman.json).
        channelType: "WAAS",
        phoneNumber: params.phoneNumber,
        tier: params.tier,
        email: params.email,
        userPhoto: d.userPhoto,
        idType,
        idNumber: d.idNumber,
        idIssueDate,
        idExpiryDate,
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
        /*
         * `approvalStatus` is sent only when configured and is refused in production
         * (../../psb-upgrade-approval.ts). 9PSB document no values for it. Spread so an
         * unset value sends no key at all.
         */
        ...(upgradeApprovalStatus() ? { approvalStatus: upgradeApprovalStatus() } : {}),
      });

      /*
       * 9PSB return top-level SUCCESS when they accept the request
       * ("Wallet Upgrade request Submitted!", data "Your request is now under review"); the upgrade
       * is still pending. The caller grants the tier on SUCCESS, so return SUCCESS only on an
       * explicit completion signal.
       * Everything else is PENDING, and the §9b webhook (confirmed via `upgrade_status`) raises the tier.
       */
      const status = String(res?.status ?? "").toUpperCase();
      const detail = `${res?.data?.message ?? ""} ${res?.data?.status ?? ""}`.toLowerCase();
      const completed = /\b(completed|approved|upgraded)\b/.test(detail);

      const normalized: "SUCCESS" | "PENDING" | "FAILED" =
        status === "FAILED" ? "FAILED" : completed ? "SUCCESS" : "PENDING";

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

  /**
   * Upgrade a tier-2 wallet to tier 3 via §14/§15 `POST /walletUpgrade-tier3-base64`.
   * It takes only accountNumber, bvn, nin and proofOfAddressVerification. Same guards as
   * `upgradeWalletTier`: proof of address required, 100,000-character image cap, and a submit
   * response is PENDING unless it signals completion. The §9b webhook raises the tier.
   */
  async upgradeWalletToTier3(params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    proofOfAddressVerification: string;
  }): Promise<WalletTierUpgradeDTO> {
    const proof = params.proofOfAddressVerification;
    if (!proof) {
      return {
        status: "FAILED",
        message: "proofOfAddressVerification is required for a tier 3 upgrade.",
        meta: { missing: ["proofOfAddressVerification"] },
      };
    }
    if (base64CharLength(proof) > PSB_IMAGE_MAX_BASE64_CHARS) {
      return {
        status: "FAILED",
        message:
          `proofOfAddressVerification exceeds 9PSB's ` +
          `${PSB_IMAGE_MAX_BASE64_CHARS.toLocaleString("en-US")}-character base64 limit ` +
          `(${base64CharLength(proof).toLocaleString("en-US")} chars). Re-compress it at a lower resolution.`,
        meta: { field: "proofOfAddressVerification", limit: PSB_IMAGE_MAX_BASE64_CHARS },
      };
    }
    if (!/^\d{11}$/.test(String(params.nin ?? ""))) {
      return {
        status: "FAILED",
        message: "A valid 11-digit NIN is required for a tier 3 upgrade.",
        meta: { field: "nin" },
      };
    }

    try {
      const res = await psb.walletUpgradeTier3Base64({
        accountNumber: params.accountNumber,
        bvn: params.bvn,
        nin: params.nin,
        proofOfAddressVerification: proof,
      });

      // Same mapping as `upgradeWalletTier`: only an explicit completion is SUCCESS.
      const status = String(res?.status ?? "").toUpperCase();
      const detail = `${res?.data?.message ?? ""} ${res?.data?.status ?? ""}`.toLowerCase();
      const completed = /\b(completed|approved|upgraded)\b/.test(detail);
      const normalized: "SUCCESS" | "PENDING" | "FAILED" =
        status === "FAILED" ? "FAILED" : completed ? "SUCCESS" : "PENDING";

      return {
        status: normalized,
        message: res?.message ?? "Tier 3 upgrade request submitted",
        tier: "3",
        meta: { raw: res },
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "upgradeWalletToTier3");
    }
  }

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
      // 9PSB's own NUBANs (120001) go to wallet_enquiry, not NIBSS. The branch lives in
      // resolveBankAccountName so this and psb-transfers.ts agree.
      const r = await psb.resolveBankAccountName(accountNumber, bankCode);
      return {
        accountNumber: r.accountNumber,
        accountName:   r.accountName,
        bankCode:      r.bankCode,
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBankAccount");
    }
  }

  async disburseFunds(params: {
    amount:                   number;
    reference:                string;
    narration:                string;
    destinationBankCode:      string;
    destinationAccountNumber: string;
    currency?:                string;
    sourceAccountNumber:      string;
    /** Mandatory at 9PSB; see IPaymentProvider.disburseFunds and walletToOtherBank. */
    destinationAccountName:   string;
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
   * Build the TSQ body. `transactionId` alone is valid (per the Postman collection);
   * the other §8 fields are added when the caller has them.
   */
  private buildRequeryParams(
    reference: string,
    ctx: TransactionQueryContext | undefined,
  ): psb.WalletRequeryParams {
    const params: psb.WalletRequeryParams = { transactionId: reference };
    if (ctx?.amount !== undefined && ctx.amount !== null) params.amount = ctx.amount;
    if (ctx?.accountNumber) params.accountNo = ctx.accountNumber;
    if (ctx?.transactionDate) params.transactionDate = psb.toPsbApiDate(ctx.transactionDate);
    // Only claim a transaction type when we actually know one.
    if (ctx?.transactionType) params.transactionType = ctx.transactionType;
    else if (ctx?.accountNumber || ctx?.amount !== undefined) {
      params.transactionType = psb.PSB_TXN_TYPE_OTHER_BANKS;
    }
    return params;
  }

  async getDisbursementStatus(
    reference: string,
    ctx?: TransactionQueryContext,
  ): Promise<DisbursementDTO> {
    try {
      const r = await psb.walletRequery(
        this.buildRequeryParams(reference, ctx),
      );
      return {
        reference,
        paymentReference: r.reference || reference,
        status:           psb.mapDisbursementStatus(r.responseCode),
        // Echo the queried amount; requery does not return it.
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

  async verifyTransaction(
    transactionReference: string,
    ctx?: TransactionQueryContext,
  ): Promise<TransactionStatusDTO> {
    try {
      const r = await psb.walletRequery(
        this.buildRequeryParams(transactionReference, ctx),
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

  // Card payments, virtual cards, customers and merchant tokens: unsupported by 9PSB.
  async initializeCardPayment(): Promise<CardPaymentInitDTO> {
    throw new UnsupportedOperationError(PROVIDER, "initializeCardPayment");
  }
  async verifyCardPayment(): Promise<CardPaymentVerifyDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCardPayment");
  }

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
  async fundVirtualCard(): Promise<CardFundingReceipt> {
    throw new UnsupportedOperationError(PROVIDER, "fundVirtualCard");
  }
  async withdrawFromVirtualCard(): Promise<CardWithdrawalReceipt> {
    throw new UnsupportedOperationError(PROVIDER, "withdrawFromVirtualCard");
  }
  async getCardTransactions(): Promise<CardTransactionDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getCardTransactions");
  }

  async createCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createCustomer");
  }
  async verifyCustomerAddress(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCustomerAddress");
  }
  async getCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getCustomer");
  }

  /**
   * Not applicable, since 9PSB issues no cards. Throws so the sync can tell this apart from success.
   */
  async submitCustomerKyc(_params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "submitCustomerKyc");
  }
  async terminateCustomerCards(): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateCustomerCards");
  }

  async listMerchantTokens(): Promise<MerchantTokenDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listMerchantTokens");
  }
  async revokeMerchantToken(): Promise<{ success: boolean; merchantName: string }> {
    throw new UnsupportedOperationError(PROVIDER, "revokeMerchantToken");
  }

  // Unsupported: 9PSB uses inbound notifications, not signed webhooks.
  async processWebhook(): Promise<WebhookEventDTO> {
    throw new UnsupportedOperationError(PROVIDER, "processWebhook");
  }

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
