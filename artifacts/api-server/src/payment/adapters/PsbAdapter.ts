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
 *   verifyBvn              → POST /api/v1/identity/initiate with `bvn` (OTP, or
 *                            FACIAL when a selfie is supplied). This line previously
 *                            read "POST /api/v1/get_wallet (§16 existence pre-check
 *                            only)", which is not what the method does.
 *   verifyNin              → POST /api/v1/identity/initiate with `nin` (implemented
 *                            below). This line previously read "UNSUPPORTED (no such
 *                            endpoint)" while the method underneath called it — the
 *                            endpoint is in 9PSB's Postman collection and 9PSB have
 *                            confirmed its OTP behaviour. NOTE: 9PSB have also
 *                            confirmed standalone NIN verification is unavailable in
 *                            the SANDBOX, so no customer route calls this today —
 *                            Tier 2 rides on §6a wallet_upgrade instead.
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
/*
 * 9PSB's own per-image base64 limit, from the shared Tier 2 package rather than
 * restated here. Both clients validate against the same constant, so a bundle that
 * passes in the app cannot be rejected by this check for a different number.
 */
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
 *
 * Reported: a customer skipped the selfie on "Verify your BVN", tapped Verify, and went straight
 * to the dashboard with an account number — no selfie, and no code. The adapter treated ANY
 * `SUCCESS` as verified, including one for a request made in OTP mode, and treated a missing
 * `validated` flag as true. In OTP mode the code sent to the BVN phone IS the proof that the
 * person holding the app owns the BVN; a `SUCCESS` that skips it proves nothing about who is
 * holding the phone, only that the BVN exists.
 *
 * So:
 *  - FACIAL counts only with an explicit `validated: true` — the selfie matched the BVN photo.
 *  - OTP never completes here. A `SUCCESS` is downgraded to `PENDING`, so the customer is asked
 *    for the code, and verification completes only through identity/verify-otp.
 *  - Anything else passes through unchanged.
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
   * Declared false rather than left undefined.
   *
   * 9PSB publishes no card-issuance API, so every card method below throws
   * `UnsupportedOperationError` — merchant tokens included. Omitting this field leaves
   * `merchantTokensSupported` reading `undefined`, and the product then OFFERS the feature and
   * discovers it does not exist by calling it, which surfaced to a customer as a retry prompt on
   * their own Connected Subscriptions screen for an API that has never existed.
   *
   * An adapter that cannot do something should say so, not stay silent and let the caller find
   * out.
   */
  readonly supportsMerchantTokens = false;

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
    /** ISO `yyyy-MM-dd`, `yyyy/MM/dd`, or legacy `dd/MM/yyyy` — converted to 9PSB's `dd/MM/yyyy` wire format here. */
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
      // stores ISO dates and human-readable genders; 9PSB requires `DD/MM/YYYY`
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

  // ── Identity — POST /api/v1/identity/initiate ────────────────────────────
  //
  // RESTORED 2026-08-12. These endpoints are real (confirmed in the official
  // Postman collection with 8 + 4 saved responses); an earlier audit wrongly
  // deleted them because they're absent from the v3.0 PDF's numbered sections.
  //
  // OTP mode returns PENDING with a maskedPhone — identity is NOT yet proven.
  // Callers MUST treat PENDING as unverified and complete the flow via
  // completeIdentityOtp(). Auto-upgrading on PENDING is a KYC control failure.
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
          // For the Identity Vault: the number 9PSB says it verified (checked against the one the
          // customer submitted) and the rest of the returned profile.
          identityNo:     d?.identityNo,
          middleName:     d?.middleName,
          email:          d?.email,
          // Exactly what 9PSB returned — `phoneNumber` above falls back to the submitted number,
          // which must never be recorded as provider-verified.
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
   * NIN verification — same endpoint, `nin` instead of `bvn`.
   * 9PSB requires the customer's phone number, so it is demanded rather than
   * fabricated.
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
   * POST /api/v1/identity/verify-otp — only a SUCCESS here proves identity.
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

    /*
     * idType is a numeric code, not a label. WaaS v3.1 §6a settles this:
     *
     *   1 – National ID (NIN)   ← recommended by 9PSB
     *   2 – Driver's Licence
     *   3 – Voter's Card
     *   4 – International Passport
     *
     * Nothing here previously constrained it: `d.idType` was passed straight
     * through, so the value depended entirely on whatever the caller happened to
     * send. That is why Tier 2 upgrades were rejected with no useful reason —
     * plausible-looking labels ("NIN", "NATIONAL_ID", "National ID") are all
     * invalid, and the provider answers with a generic parameter error rather than
     * naming the field. Validating locally turns a provider rejection into a
     * message that says what the value must be.
     */
    /*
     * The codes come from `kyc-id-types.ts`, which declares itself the single
     * source of truth for them. This function used to keep its own private copy of
     * the same four codes, which made that claim false: a change to one map and not
     * the other yields a request that passes our validation and is rejected by the
     * provider, or one the customer-facing route rejects while the provider would
     * have accepted it. Same values, two places, no test that they agree.
     */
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

    // Mandatory per doc §6a. Listed explicitly so the failure message tells the
    // caller exactly what to collect instead of a generic provider rejection.
    const required: Array<[string, unknown]> = [
      ["userPhoto", d.userPhoto],
      ["idNumber", d.idNumber],
      ["idIssueDate", d.idIssueDate],
      ["idCardFront", d.idCardFront],
      // §6a lists idCardBack as Mandatory for the JSON endpoint (it is Optional
      // only on the multipart variant §6b). It was missing from this list, so a
      // request could pass our own validation and then be rejected by 9PSB.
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
    /*
     * idExpiryDate is "Mandatory, Optional for NIN" (§6a). A NIN does not expire,
     * so requiring it for type 1 would make Tier 2 impossible; not requiring it
     * for the other three guarantees a provider rejection.
     *
     * Read from `requiresExpiry` rather than re-testing `idType !== "1"`, so the
     * rule lives with the codes it describes instead of being restated as a magic
     * literal here.
     */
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
     * 9PSB cap each base64 image at 100,000 characters, in writing: "if you are
     * using Base64 to pass the image, the character length should not exceed 100,000
     * characters."
     *
     * Checked here for the same reason every other §6a rule is checked here — the
     * provider answers an oversized bundle with a generic error that does not name
     * the field, and five images make "which one" the entire question. This names
     * each offender and by how much.
     *
     * It is a real ceiling, not a formality: our own clients previously allowed
     * 1.6 MB per image (~2.13M characters, 21x over), and the successful sandbox
     * round-trip used a 772-byte fixture — about 1,030 characters — so nothing in
     * the proven path ever approached the limit.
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

    /*
     * Normalise the document dates before they reach the provider.
     *
     * These were the only 9PSB dates sent unvalidated — see `toPsbIdDate`. A
     * malformed date now fails here, naming the field, instead of becoming an
     * opaque provider rejection that looks like a KYC problem.
     */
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
        /*
         * `channelType` IS part of the provider's contract.
         *
         * This comment previously claimed the opposite — "it is our own invention…
         * a candidate cause of upgrade rejections" — and named it as the first
         * thing to try removing when Tier 2 failed. That was wrong, and wrong in
         * the expensive direction: it pointed debugging at a correct field.
         * 9PSB's own Postman collection ("WALLET AS A SERVICE - BUEZ Final",
         * WALLET / wallet Upgrade) lists `channelType` in the request body
         * alongside accountNumber, bvn, nin, accountName, phoneNumber, tier and
         * email. See docs/9psb-waas.postman.json, which is that collection
         * committed verbatim.
         */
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
         * `approvalStatus` — omitted unless explicitly configured, and refused outright
         * in production. See ../../psb-upgrade-approval.ts for why.
         *
         * 9PSB list this field in their own collection with no documented vocabulary,
         * and they have said Tier 2 can be completed automatically in the sandbox. This
         * is the most plausible mechanism, so it is wired as configuration: the moment
         * they name the value it can be set and tested without a code change.
         *
         * Spread rather than assigned, so an unset variable sends NO key at all. A
         * literal `approvalStatus: undefined` would still serialise the property on some
         * paths, and offering the provider an empty approval state is a different
         * request from not mentioning approval.
         */
        ...(upgradeApprovalStatus() ? { approvalStatus: upgradeApprovalStatus() } : {}),
      });

      /*
       * A submit response is an ACKNOWLEDGEMENT, not a completed upgrade.
       *
       * This previously mapped a top-level `status: "SUCCESS"` straight to SUCCESS,
       * and the caller grants `kycTier: 2` on SUCCESS. Observed sandbox response to
       * a valid tier 2 submission (2026-08-18, account 11000901xx):
       *
       *   HTTP 200
       *   { "status": "SUCCESS",
       *     "message": "Wallet Upgrade request Submitted!",
       *     "data": { "message": "Your request is now under review",
       *               "status": "Successful" } }
       *
       * and `POST /api/v1/upgrade_status` for the same account immediately after:
       *
       *   { "status": "SUCCESS", "message": "Status request successful",
       *     "data": { "message": "Pending", "status": "Successful" } }
       *
       * So the provider's top-level SUCCESS means "we accepted your request"; the
       * upgrade itself is PENDING. Mapping that to SUCCESS raised the customer to
       * Tier 2 — higher transfer limits and USD card eligibility — on a KYC upgrade
       * 9PSB had not approved. The comment that used to sit here stated the correct
       * intent ("an accepted-but-unreviewed upgrade surfaces later via the §9b
       * webhook") but the condition did not implement it, because acceptance and
       * completion are both reported as SUCCESS.
       *
       * Tier is therefore granted ONLY on an explicit completion signal. Everything
       * else is PENDING, and the §9b webhook (confirmed against `upgrade_status`)
       * promotes it. Erring towards PENDING is the safe direction: a tier granted
       * late is an inconvenience, a tier granted on an unapproved upgrade is a
       * compliance failure.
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
   * §14/§15 — the DEDICATED tier-2 → tier-3 upgrade, `POST /walletUpgrade-tier3-base64`.
   *
   * 9PSB stated (15 Sep) that an already-tier-2 wallet moves up through a separate endpoint that
   * takes only `{accountNumber, bvn, nin, proofOfAddressVerification}` — not the full §6a bundle.
   * This is the standard path for a customer who completed tier 2 earlier; the combined
   * `wallet_upgrade` with `tier:"3"` remains for a one-step tier-3 that also supplies the tier-2
   * documents, and is left untouched.
   *
   * The same three guards `upgradeWalletTier` applies are applied here, and for the same reason —
   * the provider answers a bad request with an opaque error that names no field:
   *   · proof of address is mandatory and must be present;
   *   · every base64 image is held to 9PSB's 100,000-character ceiling;
   *   · a submit response is an ACKNOWLEDGEMENT, not a completed upgrade — SUCCESS is returned only
   *     on an explicit completion signal, everything else is PENDING, and the tier is raised by the
   *     §9b webhook once `upgrade_status` confirms it. Never grant tier 3 on the submit response.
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

      /*
       * Identical mapping to `upgradeWalletTier`: acceptance is PENDING, only an explicit
       * completion is SUCCESS. Erring toward PENDING is the safe direction — a tier granted late is
       * an inconvenience; a tier granted on an unapproved upgrade is a compliance failure.
       */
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
      // Routes 9PSB's own NUBANs (120001) to wallet_enquiry rather than over NIBSS.
      // See resolveBankAccountName — the branch is deliberately in the provider module
      // so this seam and psb-transfers.ts cannot disagree about it.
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

  // ── Disbursements ─────────────────────────────────────────────────────────
  async disburseFunds(params: {
    amount:                   number;
    reference:                string;
    narration:                string;
    destinationBankCode:      string;
    destinationAccountNumber: string;
    currency?:                string;
    sourceAccountNumber:      string;
    /** Mandatory at 9PSB — see IPaymentProvider.disburseFunds and walletToOtherBank. */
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
   * Build the §8 TSQ body. All five fields are mandatory per the doc, so a
   * missing one is a hard error here rather than an opaque 9PSB rejection.
   */
  /**
   * Build the TSQ body.
   *
   * `transactionId` alone is a valid request (proven by the official Postman
   * collection), so this never rejects a caller that only holds a reference.
   * The PDF's additional §8 fields are attached opportunistically when the
   * caller supplied them.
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
  async fundVirtualCard(): Promise<CardFundingReceipt> {
    throw new UnsupportedOperationError(PROVIDER, "fundVirtualCard");
  }
  async withdrawFromVirtualCard(): Promise<CardWithdrawalReceipt> {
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

  /**
   * Not applicable: this provider issues no cards, so it holds no card customer
   * to attach KYC to. Throwing rather than no-op'ing keeps the sync's "nothing to
   * do here" distinct from "submitted successfully".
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
