import { paymentConfig } from "../config/PaymentConfig.js";
import { toProviderDateOfBirth } from "../../providerDateFormat.js";
import {
  UnsupportedOperationError,
  ValidationError,
  IndeterminateOutcomeError,
  NotFoundError,
  type PaymentError,
} from "../types/errors.js";
import type { IPaymentProvider, ProviderName } from "../types/IPaymentProvider.js";
import type {
  BankAccountDTO,
  BankDTO,
  BvnVerificationDTO,
  CardPaymentInitDTO,
  CardPaymentVerifyDTO,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  CustomerExactMatchLookup,
  CustomerStatus,
  VerifiedKycProfile,
  DisbursementDTO,
  HealthCheckDTO,
  MerchantTokenDTO,
  NinVerificationDTO,
  TransactionStatusDTO,
  VirtualAccountDTO,
  VirtualCardDTO,
  CardFundingReceipt,
  CardWithdrawalReceipt,
  WalletTierUpgradeDTO,
  WebhookEventDTO,
} from "../types/dtos.js";
import { getProviderCustomerId } from "../providerCustomers.js";
import { exactProviderTransactionId } from "../providerTransactionId.js";
import { swervClient, toPaymentError } from "./swerv/SwervClient.js";
import { fromWireAmount, toWireAmount } from "./swerv/amounts.js";
import { toSwervNigerianPhone } from "./swerv/phone.js";
import {
  classifyFundResponse,
  confirmFundingInLedger,
  SwervFundNotSettledError,
  type FundSettlement,
} from "./swerv/fundSettlement.js";
import {
  decryptCardDetails,
  describeDecryptFailure,
  maskPan,
  splitExpiry,
  type SwervCardSecrets,
} from "./swerv/cardDetails.js";
import { readBillingAddress } from "./swerv/billingAddress.js";
import {
  describesAcceptedNotConfirmed,
  describesAlreadyInTargetState,
  intendedStatusAfter,
  mapSwervCardStatus,
  mapSwervTransactionStatus,
  mapSwervTransactionType,
} from "./swerv/status.js";
import type {
  SwervCardCreationResponse,
  SwervCardIssuer,
  SwervCardTransaction,
  SwervCardType,
  SwervCreateCardInput,
  SwervCustomer,
  SwervSuccessResponse,
  SwervTransactionEnvelope,
  SwervVirtualCard,
} from "./swerv/types.js";

const PROVIDER: ProviderName = "swerv";

const SUPPORTED_COMBINATIONS: Record<string, Partial<Record<SwervCardIssuer, SwervCardType[]>>> = {
  USD: {
    VISA: ["DEFAULT", "LITE", "COOPERATE"],
    MASTERCARD: ["LITE"],
  },
  NGN: {
    VERVE: ["DEFAULT"],
  },
};

export function parseSwervTier(tier: string | null | undefined): number | undefined {
  const raw = (tier ?? "").trim().toLowerCase();
  if (!raw) return undefined;

  if (raw.replace(/[_\s-]+/g, "") === "fullkyc" || raw === "full") return 2;

  const digits = /(\d+)/.exec(raw);
  if (digits) return Number(digits[1]);

  const WORDS: Record<string, number> = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  };
  for (const [word, value] of Object.entries(WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(raw.replace(/[_-]+/g, " "))) return value;
  }
  return undefined;
}

const CONTRACTED_CURRENCIES: readonly string[] = ["USD", "NGN"];

/**
 * Swerv KYC tiers, as their API names them.
 *
 * ONE takes BVN, date of birth, phone and residential address, and is approved synchronously for
 * a Nigerian BVN. It is enough for the naira (Verve) card. FULL additionally needs the ID document
 * and a passport photograph as image URLs; without them Swerv answers 500 "Field validation for
 * 'Document' failed", which used to leave every customer at "card profile needs attention".
 * FULL is sent only when PulsePay can supply both images.
 */
const SWERV_KYC_TIER_BASIC = "ONE";
const SWERV_KYC_TIER = "FULL";

const SWERV_CARD_CREATION_MINIMUM_AMOUNT = 1;

const TYPES_REQUIRING_CARDHOLDER_DETAILS: readonly SwervCardType[] = ["LITE"];

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

interface NormalisedExactIdentity {
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
}

function normaliseIdentityText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalised = value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
  return normalised || null;
}

function normaliseExactIdentity(value: CustomerExactMatchLookup): NormalisedExactIdentity | null {
  const email = normaliseIdentityText(value.email);
  const firstName = normaliseIdentityText(value.firstName);
  const lastName = normaliseIdentityText(value.lastName);
  if (!email || !firstName || !lastName) return null;
  try {
    return { email, firstName, lastName, phone: toSwervNigerianPhone(value.phone) };
  } catch {
    return null;
  }
}

function exactIdentityMatches(
  candidate: SwervCustomer,
  expected: NormalisedExactIdentity,
): boolean {
  if (
    normaliseIdentityText(candidate.email) !== expected.email ||
    normaliseIdentityText(candidate.first_name) !== expected.firstName ||
    normaliseIdentityText(candidate.last_name) !== expected.lastName
  ) {
    return false;
  }

  // A missing provider phone is insufficient evidence for an identity-binding operation.
  // Do not adopt on name/email alone; support can reconcile records Swerv cannot identify fully.
  const candidatePhone = nonEmpty(candidate.phone_number);
  if (!candidatePhone) return false;
  try {
    return toSwervNigerianPhone(candidatePhone) === expected.phone;
  } catch {
    return false;
  }
}

export class SwervAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = PROVIDER;

  async createVirtualCard(params: {
    userId: string;
    currency: string;
    nameOnCard: string;
    fundingAmountUsd?: number;
    network?: string;
    cardholder?: {
      phone: string;
      documentType?: string;
      documentNumber?: string;
    };
  }): Promise<VirtualCardDTO> {
    const op = "createVirtualCard";
    const currency = (params.currency ?? "USD").toUpperCase();

    if (!CONTRACTED_CURRENCIES.includes(currency)) {
      throw new ValidationError(
        PROVIDER,
        `PulsePay's Swerv integration covers ${CONTRACTED_CURRENCIES.join(", ")} cards only — ` +
          `refusing to issue a ${currency} card. Swerv's API may well offer it, but PulsePay ` +
          `has no commercial agreement for it, so issuing one would put an uncontracted card ` +
          `in a customer's hands and charge them for it. Add the currency to ` +
          `CONTRACTED_CURRENCIES once there is an agreement — and check that ` +
          `SUPPORTED_COMBINATIONS has a scheme for it, because Swerv accepts only one ` +
          `issuer/type pair per currency.`,
      );
    }

    try {
      const customerId = await getProviderCustomerId(params.userId, PROVIDER);
      if (!customerId) {
        throw new ValidationError(
          PROVIDER,
          `user ${params.userId} has no Swerv customer id; register the customer ` +
            `(createCustomer) before issuing a card — Swerv requires customer_id on POST /cards`,
        );
      }

      const { issuer, type } = this.resolveCardProduct(currency, params.network);

      const body: SwervCreateCardInput = {
        currency,
        customer_id: customerId,
        issuer,
        type,
        name_on_card: params.nameOnCard,
        amount: SWERV_CARD_CREATION_MINIMUM_AMOUNT,
      };

      if (TYPES_REQUIRING_CARDHOLDER_DETAILS.includes(type)) {
        const phone = nonEmpty(params.cardholder?.phone);
        const documentType = nonEmpty(params.cardholder?.documentType);
        const documentNumber = nonEmpty(params.cardholder?.documentNumber);
        const missing = [
          !phone ? "phone" : null,
          !documentType ? "documentType" : null,
          !documentNumber ? "documentNumber" : null,
        ].filter((field): field is string => field !== null);
        if (missing.length > 0) {
          throw new ValidationError(
            PROVIDER,
            `Swerv ${type} cards require a verified phone and identity document; ` +
              `the cardholder profile is missing ${missing.join(", ")}`,
          );
        }

        body.phone_number = toSwervNigerianPhone(phone!);
        body.document = {
          document_type: documentType!,
          document_number: documentNumber!,
        };
      }

      if (typeof params.fundingAmountUsd === "number" && params.fundingAmountUsd > 0) {
        throw new ValidationError(
          PROVIDER,
          `refusing to pre-fund at creation: Swerv documents POST /cards \`amount\` as the ` +
            `currency's MAJOR unit while fund/withdraw use the smallest unit, and the two ` +
            `readings differ by 100x. Issue the card first, then call fundVirtualCard — that ` +
            `endpoint's unit is unambiguous and already correct.`,
        );
      }

      const created = await swervClient.request<SwervCardCreationResponse>("POST", "/cards", body);
      const cardId = created?.card_id;
      if (!cardId) {
        throw new IndeterminateOutcomeError(
          PROVIDER,
          `POST /cards returned 2xx without card_id (message: ${created?.message ?? "none"}); issuance outcome is unknown`,
        );
      }

      console.log(`[Swerv] issued card ${cardId} for user ${params.userId} (${currency}/${issuer})`);

      const hydrated = await this.safeReadCard(cardId);
      if (hydrated) return hydrated;

      return {
        cardId,
        maskedNumber: "•••• •••• •••• ••••",
        expiryMonth: "",
        expiryYear: "",
        cardType: issuer,
        currency,
        balance: 0,
        status: "pending",
        nameOnCard: params.nameOnCard,
        providerRef: cardId,
        isMock: false,
      };
    } catch (err) {
      throw this.fail(err, op);
    }
  }

  async getVirtualCard(cardId: string): Promise<VirtualCardDTO> {
    try {
      const raw = await swervClient.request<SwervVirtualCard>("GET", `/cards/${encodeURIComponent(cardId)}`);
      if (!raw || !raw.id) throw new NotFoundError(PROVIDER, `card ${cardId}`);
      return this.toVirtualCardDTO(raw, cardId);
    } catch (err) {
      throw this.fail(err, "getVirtualCard");
    }
  }

  async listVirtualCards(_userId: string): Promise<VirtualCardDTO[]> {
    throw new UnsupportedOperationError(
      PROVIDER,
      "listVirtualCards (Swerv's GET /cards is business-wide and carries no customer id — " +
        "use PulsePay's virtual_cards table, which is the source of truth for card ownership)",
    );
  }

  async freezeVirtualCard(cardId: string): Promise<CardStatusDTO> {
    return this.cardStateCall(cardId, "freeze");
  }

  async unfreezeVirtualCard(cardId: string): Promise<CardStatusDTO> {
    return this.cardStateCall(cardId, "unfreeze");
  }

  async terminateVirtualCard(cardId: string): Promise<void> {
    await this.cardStateCall(cardId, "terminate");
  }

  async fundVirtualCard(
    cardId: string,
    amount: number,
    currency: string,
  ): Promise<CardFundingReceipt> {
    this.assertMoneyMovementAllowed("fundVirtualCard");
    let settlement: FundSettlement;
    try {
      const res = await swervClient.request<SwervTransactionEnvelope>(
        "POST",
        `/cards/${encodeURIComponent(cardId)}/fund`,
        { amount: toWireAmount(amount, currency) },
      );
      settlement = classifyFundResponse(res);
    } catch (err) {
      throw this.fail(err, "fundVirtualCard");
    }

    if (settlement.kind !== "settled") {
      if (settlement.kind === "indeterminate") {
        const confirmed = await this.confirmFundingFromLedger(cardId, settlement);
        if (confirmed) {
          return {
            card: await this.getVirtualCard(cardId),
            providerTransactionId: settlement.providerTransactionId,
            providerReference: settlement.providerReference,
            providerStatus: confirmed,
          };
        }
      }
      throw new SwervFundNotSettledError(settlement);
    }

    return {
      card: await this.getVirtualCard(cardId),
      providerTransactionId: settlement.providerTransactionId,
      providerReference: settlement.providerReference,
      providerStatus: settlement.providerStatus,
    };
  }

  static FUND_CONFIRM_DELAYS_MS: readonly number[] = [600, 1100, 1800];

  private async confirmFundingFromLedger(
    cardId: string,
    settlement: Extract<FundSettlement, { kind: "indeterminate" }>,
  ): Promise<string | null> {
    const providerTransactionId = settlement.providerTransactionId;
    if (!providerTransactionId?.trim()) return null;

    let lastReason = "not attempted";
    for (const waitMs of SwervAdapter.FUND_CONFIRM_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      let raw: SwervCardTransaction[] | undefined;
      try {
        raw = await swervClient.request<SwervCardTransaction[]>(
          "GET",
          `/cards/${encodeURIComponent(cardId)}/transactions`,
          undefined,
          { query: { page: 1, limit: 50 } },
        );
      } catch (err) {
        lastReason = `the ledger could not be read (${(err as any)?.message ?? "unknown error"})`;
        continue;
      }

      const outcome = confirmFundingInLedger(
        Array.isArray(raw) ? raw : [],
        providerTransactionId,
      );
      if (outcome.kind === "confirmed") {
        console.log(
          `[Swerv] funding on ${cardId} confirmed from the card ledger as ` +
            `${outcome.providerStatus} (${settlement.providerStatus ?? "no status"} at the call)`,
        );
        return outcome.providerStatus;
      }
      lastReason = outcome.reason;
    }

    console.log(
      `[Swerv] funding on ${cardId} not confirmed within the request window: ${lastReason}`,
    );
    return null;
  }

  readonly withdrawalSettlement = "CONFIRMED_BY_WEBHOOK" as const;

  async withdrawFromVirtualCard(
    cardId: string,
    amount: number,
    currency: string,
  ): Promise<CardWithdrawalReceipt> {
    this.assertMoneyMovementAllowed("withdrawFromVirtualCard");
    try {
      const res = await swervClient.request<SwervTransactionEnvelope>(
        "POST",
        `/cards/${encodeURIComponent(cardId)}/withdraw`,
        { amount: toWireAmount(amount, currency) },
      );

      return {
        card: await this.getVirtualCard(cardId),
        providerTransactionId: nonEmpty(res?.transaction?.id),
        providerReference: nonEmpty(res?.transaction?.reference),
      };
    } catch (err) {
      throw this.fail(err, "withdrawFromVirtualCard");
    }
  }

  async getCardTransactions(cardId: string): Promise<CardTransactionDTO[]> {
    try {
      const raw = await swervClient.request<SwervCardTransaction[]>(
        "GET",
        `/cards/${encodeURIComponent(cardId)}/transactions`,
        undefined,
        { query: { page: 1, limit: 50 } },
      );
      if (!Array.isArray(raw)) return [];
      return raw.map((t) => this.toCardTransactionDTO(t));
    } catch (err) {
      throw this.fail(err, "getCardTransactions");
    }
  }

  readonly cardPinCurrencies = ["NGN"] as const;

  async setCardPin(cardId: string, pin: string): Promise<void> {
    if (!/^\d{4}$/.test(pin)) {
      throw new ValidationError(PROVIDER, "card PIN must be exactly four digits");
    }
    try {
      await swervClient.request<SwervSuccessResponse>(
        "PATCH",
        `/cards/${encodeURIComponent(cardId)}/pin`,
        { pin },
      );
    } catch (err) {
      throw this.fail(err, "setCardPin");
    }
  }

  async verifyAuthentication(): Promise<void> {
    await swervClient.verifyAuthentication();
  }

  async createCustomer(params: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
    address?: { street: string; city: string; state: string; postalCode: string };
  }): Promise<CustomerDTO> {
    const op = "createCustomer";
    /*
     * Everything Swerv's tier ONE KYC needs is checked before the customer record is created.
     * Tested against the Swerv sandbox: tier "1" is rejected ("Invalid kyc tier: 1"), and tier
     * "ONE" also requires address, city, state and postal_code. Creating the record and then
     * failing the KYC left customers registered as PENDING with no identity on file.
     */
    const missing: string[] = [];
    if (!params.firstName?.trim()) missing.push("firstName");
    if (!params.lastName?.trim()) missing.push("lastName");
    if (!params.email?.trim()) missing.push("email");
    if (!/^\d{11}$/.test(params.bvn ?? "")) missing.push("bvn");
    if (!params.address?.street?.trim()) missing.push("address.street");
    if (!params.address?.city?.trim()) missing.push("address.city");
    if (!params.address?.state?.trim()) missing.push("address.state");
    if (!params.address?.postalCode?.trim()) missing.push("address.postalCode");
    if (missing.length) {
      throw new ValidationError(PROVIDER, `createCustomer: missing or invalid ${missing.join(", ")}`);
    }
    let dateOfBirth: string;
    let phoneNumber: string;
    try {
      dateOfBirth = toProviderDateOfBirth(params.dateOfBirth);
      phoneNumber = toSwervNigerianPhone(params.phone);
    } catch (err) {
      throw new ValidationError(
        PROVIDER,
        err instanceof Error ? err.message : "Customer identity details are invalid",
      );
    }
    const address = params.address!;

    try {
      const created = await swervClient.request<SwervCustomer>("POST", "/customers", {
        firstname: params.firstName,
        lastname: params.lastName,
        email: params.email,
        country: "NG",
      });

      const customerId = created?.id;
      if (!customerId) {
        throw new ValidationError(PROVIDER, "POST /customers returned no customer id");
      }

      let kycError: string | undefined;
      try {
        await swervClient.request<SwervSuccessResponse>(
          "POST",
          `/customers/${encodeURIComponent(customerId)}/kyc`,
          {
            tier: SWERV_KYC_TIER_BASIC,
            information: {
              bvn: params.bvn,
              date_of_birth: dateOfBirth,
              phone_number: phoneNumber,
              address: address.street.trim(),
              city: address.city.trim(),
              state: address.state.trim(),
              postal_code: address.postalCode.trim(),
              country: "NG",
            },
          },
        );
      } catch (kycErr) {
        kycError = kycErr instanceof Error ? kycErr.message : String(kycErr);
        console.error(`[Swerv] customer ${customerId} created but tier ONE KYC submission failed: ${kycError}`);
      }

      // The record from POST /customers predates the KYC, so it always reads PENDING with no
      // tier. Read it back so what we store matches what Swerv now holds.
      const after = kycError ? null : await this.getCustomer(customerId).catch(() => null);
      return {
        customerId,
        firstName: created.first_name ?? params.firstName,
        lastName: created.last_name ?? params.lastName,
        email: created.email ?? params.email,
        status: kycError ? "PENDING" : after?.status ?? this.toCustomerStatus(created),
        // Eligibility is decided per card currency later; a fresh customer is never reported refused.
        cardEligible: undefined,
        providerTier: after?.providerTier ?? created.tier,
        ...(kycError ? { kycError } : {}),
      };
    } catch (err) {
      throw this.fail(err, op);
    }
  }

  async verifyCustomerAddress(params: {
    customerId: string;
    address: string;
    city: string;
    state: string;
    country?: string;
    documentType?: string;
    documentUrl?: string;
  }): Promise<CustomerDTO> {
    try {
      const body: Record<string, unknown> = {
        tier: SWERV_KYC_TIER_BASIC,
        information: {
          address: params.address,
          city: params.city,
          state: params.state,
          country: params.country ?? "NG",
        },
      };
      if (params.documentUrl || params.documentType) {
        body.document = {
          document: params.documentUrl,
          document_type: params.documentType,
        };
      }

      await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/customers/${encodeURIComponent(params.customerId)}/kyc`,
        body,
      );

      return await this.getCustomer(params.customerId);
    } catch (err) {
      throw this.fail(err, "verifyCustomerAddress");
    }
  }

  async getCustomer(customerId: string): Promise<CustomerDTO> {
    try {
      const raw = await swervClient.request<SwervCustomer>(
        "GET",
        `/customers/${encodeURIComponent(customerId)}`,
      );
      if (!raw || !raw.id) throw new NotFoundError(PROVIDER, `customer ${customerId}`);
      return this.toCustomerDTO(raw);
    } catch (err) {
      throw this.fail(err, "getCustomer");
    }
  }

  /**
   * Searches the authenticated business's customer records only to recover from a definitive
   * duplicate-identity collision. This intentionally exposes no candidate list: anything except
   * one exact, non-blacklisted identity match is indistinguishable from no match.
   */
  async findCustomerByExactMatch(params: CustomerExactMatchLookup): Promise<CustomerDTO | null> {
    const expected = normaliseExactIdentity(params);
    if (!expected) return null;

    try {
      // Swerv scopes this collection to the authenticated business. Keep identity values out of
      // paths and logs; the shared client logs only the static method/path on an auth retry.
      const raw = await swervClient.request<unknown>("GET", "/customers");
      if (!Array.isArray(raw)) return null;

      const matches = raw
        .filter((candidate): candidate is SwervCustomer => !!candidate && typeof candidate === "object")
        .filter((candidate) => !candidate.is_blacklisted && candidate.id)
        .filter((candidate) => exactIdentityMatches(candidate, expected));

      return matches.length === 1 ? this.toCustomerDTO(matches[0]!) : null;
    } catch {
      // Provider error text can echo query/profile fields. Fail closed and intentionally do not
      // log it from this privacy-sensitive read-only recovery path.
      return null;
    }
  }

  async submitCustomerKycOnly(params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<void> {
    const { customerId, profile } = params;
    try {
      const missing: string[] = [];
      if (!profile.bvn) missing.push("bvn");
      if (!profile.dateOfBirth) missing.push("dateOfBirth");
      if (!profile.phone) missing.push("phone");
      if (!profile.address?.street) missing.push("address.street");
      if (!profile.address?.city) missing.push("address.city");
      if (!profile.address?.state) missing.push("address.state");
      if (!profile.address?.postalCode) missing.push("address.postalCode");
      const withDocuments = !!(profile.documentImageUrl && profile.passportPhotoUrl);
      if (withDocuments) {
        if (!profile.documentType) missing.push("documentType");
        if (!profile.documentNumber) missing.push("documentNumber");
      }

      if (missing.length) {
        throw new ValidationError(
          PROVIDER,
          `submitCustomerKyc: Swerv requires every identity and address field, and PulsePay has ` +
            `not verified ${missing.join(", ")} for this customer. Refusing to send blanks — a ` +
            `blank accepted by the provider would record an identity check against data nobody ` +
            `verified. Collect the missing detail (postal code is part of the Tier 3 address ` +
            `review) and the sync will pick this customer up on its next pass.`,
        );
      }

      let dateOfBirth: string;
      let phoneNumber: string;
      try {
        dateOfBirth = toProviderDateOfBirth(profile.dateOfBirth!);
        phoneNumber = toSwervNigerianPhone(profile.phone!);
      } catch (err) {
        throw new ValidationError(
          PROVIDER,
          err instanceof Error ? err.message : "Customer identity details are invalid",
        );
      }

      const information: Record<string, unknown> = {
        country: profile.country ?? "NG",
        bvn: profile.bvn,
        date_of_birth: dateOfBirth,
        phone_number: phoneNumber,
        address: profile.address!.street,
        city: profile.address!.city,
        state: profile.address!.state,
        postal_code: profile.address!.postalCode,
      };

      const body: Record<string, unknown> = withDocuments
        ? {
            tier: SWERV_KYC_TIER,
            information,
            document: {
              document_type: profile.documentType,
              document_number: profile.documentNumber,
              document: profile.documentImageUrl,
              passport: profile.passportPhotoUrl,
            },
          }
        : { tier: SWERV_KYC_TIER_BASIC, information };

      await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/customers/${encodeURIComponent(customerId)}/kyc`,
        body,
      );
    } catch (err) {
      throw this.fail(err, "submitCustomerKyc");
    }
  }

  async submitCustomerKyc(params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<CustomerDTO> {
    await this.submitCustomerKycOnly(params);
    return this.getCustomer(params.customerId);
  }

  async updateCustomerContact(
    customerId: string,
    changes: { email?: string; phone?: string },
  ): Promise<void> {
    try {
      const body = {
        ...(changes.email !== undefined ? { email: changes.email } : {}),
        ...(changes.phone !== undefined
          ? { phone_number: toSwervNigerianPhone(changes.phone) }
          : {}),
      };
      await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/customers/${encodeURIComponent(customerId)}/update`,
        body,
      );
    } catch (err) {
      throw this.fail(err, "updateCustomerContact");
    }
  }

  async terminateCustomerCards(_customerId: string): Promise<void> {
    throw new UnsupportedOperationError(
      PROVIDER,
      "terminateCustomerCards (Swerv has no bulk card-termination endpoint — " +
        "terminate each card individually via terminateVirtualCard)",
    );
  }

  readonly supportsMerchantTokens = false;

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
    rawPayload: Record<string, unknown>,
    _signature: string,
  ): Promise<WebhookEventDTO> {
    const event = typeof rawPayload?.event === "string" ? rawPayload.event : "unknown";
    const data = (rawPayload?.data ?? {}) as Record<string, unknown>;

    const currency = typeof data.currency === "string" ? data.currency : undefined;
    const amountRaw = typeof data.amount === "number" ? data.amount : undefined;

    return {
      provider: PROVIDER,
      eventType: event,
      reference:
        (typeof data.reference === "string" && data.reference) ||
        (typeof data.card_id === "string" && data.card_id) ||
        (typeof data.id === "string" && data.id) ||
        "",
      amount: amountRaw === undefined ? undefined : fromWireAmount(amountRaw, currency ?? "USD"),
      currency,
      status: typeof data.status === "string" ? data.status : undefined,
      metadata: {
        cardId: data.card_id ?? data.id,
        category: data.category,
        type: data.type,
        merchantName: data.merchant_name,
        chargeType: data.charge_type,
      },
      rawPayload,
    };
  }

  async checkProviderHealth(): Promise<HealthCheckDTO> {
    const started = Date.now();
    if (!paymentConfig.swerv.enabled) {
      return {
        provider: PROVIDER,
        healthy: false,
        latencyMs: 0,
        message: "SWERV_BUSINESS_ID / SWERV_SECRET_KEY not configured",
      };
    }
    try {
      await swervClient.request<unknown>("GET", "/business");
      return {
        provider: PROVIDER,
        healthy: true,
        latencyMs: Date.now() - started,
        message: paymentConfig.swerv.isLive ? "live" : "sandbox",
      };
    } catch (err) {
      return {
        provider: PROVIDER,
        healthy: false,
        latencyMs: Date.now() - started,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async createVirtualAccount(_params: {
    accountReference: string;
    accountName: string;
    customerEmail: string;
    customerName: string;
    bvn?: string;
  }): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualAccount");
  }

  async getVirtualAccount(_accountReference: string): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualAccount");
  }

  async verifyBvn(_params: {
    bvn: string;
    name: string;
    dateOfBirth: string;
    mobileNo: string;
    image?: string;
    transactionRef?: string;
  }): Promise<BvnVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBvn");
  }

  async verifyNin(
    _nin: string,
    _opts?: { phoneNo?: string; transactionRef?: string; image?: string },
  ): Promise<NinVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyNin");
  }

  async completeIdentityOtp(
    _transactionRef: string,
    _otp: string,
  ): Promise<{ verified: boolean; message: string; responseCode?: string }> {
    throw new UnsupportedOperationError(PROVIDER, "completeIdentityOtp");
  }

  async upgradeWalletTier(_params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    accountName: string;
    phoneNumber: string;
    tier: "2" | "3";
    email: string;
  }): Promise<WalletTierUpgradeDTO> {
    throw new UnsupportedOperationError(PROVIDER, "upgradeWalletTier");
  }

  async getBanks(_forceRefresh?: boolean): Promise<BankDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getBanks");
  }

  async verifyBankAccount(_accountNumber: string, _bankCode: string): Promise<BankAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBankAccount");
  }

  async disburseFunds(_params: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    currency?: string;
    sourceAccountNumber: string;
    idempotencyKey?: string;
  }): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "disburseFunds");
  }

  async getDisbursementStatus(_reference: string): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getDisbursementStatus");
  }

  async verifyTransaction(_transactionReference: string): Promise<TransactionStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyTransaction");
  }

  async initializeCardPayment(_params: {
    email: string;
    amountNgn: number;
    reference: string;
    callbackUrl: string;
    metadata?: Record<string, unknown>;
  }): Promise<CardPaymentInitDTO> {
    throw new UnsupportedOperationError(PROVIDER, "initializeCardPayment");
  }

  async verifyCardPayment(_reference: string): Promise<CardPaymentVerifyDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCardPayment");
  }

  private resolveCardProduct(
    currency: string,
    requested?: string,
  ): { issuer: SwervCardIssuer; type: SwervCardType } {
    if (currency === "NGN") {
      return { issuer: "VERVE", type: "DEFAULT" };
    }

    const asked = (requested ?? "").trim().toUpperCase();
    if (asked && asked !== "VISA" && asked !== "MASTERCARD") {
      throw new ValidationError(
        PROVIDER,
        `Unknown card network "${requested}". PulsePay offers VISA and MASTERCARD for USD cards.`,
      );
    }
    const issuer = (asked || paymentConfig.swerv.usdCardIssuer) as SwervCardIssuer;

    const allowedForCurrency = SUPPORTED_COMBINATIONS[currency];
    if (!allowedForCurrency) {
      throw new ValidationError(
        PROVIDER,
        `Swerv issues cards in USD and NGN only — received ${currency}`,
      );
    }
    const allowedTypes = allowedForCurrency[issuer];
    if (!allowedTypes) {
      throw new ValidationError(
        PROVIDER,
        `Swerv does not issue ${currency} cards on ${issuer}; allowed issuers: ` +
          `${Object.keys(allowedForCurrency).join(", ")}`,
      );
    }

    // A customer-selected network must resolve to that network's valid retail product.
    // The legacy global type setting belongs only to requests from older clients that did
    // not choose a network; applying it to both Visa and Mastercard can create an invalid
    // Mastercard/DEFAULT or Mastercard/COOPERATE pairing.
    const configured = asked
      ? null
      : (paymentConfig.swerv.usdCardType as SwervCardType | null);
    const type: SwervCardType =
      configured ?? (allowedTypes.length === 1 ? allowedTypes[0]! : "DEFAULT");

    if (!allowedTypes.includes(type)) {
      throw new ValidationError(
        PROVIDER,
        `Swerv does not support ${currency}/${issuer}/${type}; ` +
          `${issuer} supports: ${allowedTypes.join(", ")}. ` +
          `Adjust SWERV_USD_CARD_ISSUER / SWERV_USD_CARD_TYPE.`,
      );
    }

    if (type === "COOPERATE") {
      throw new ValidationError(
        PROVIDER,
        "Swerv COOPERATE cards require rc_number, director_bvn and business_email — " +
          "company data PulsePay does not hold for individual customers.",
      );
    }

    return { issuer, type };
  }

  private async safeReadCard(cardId: string): Promise<VirtualCardDTO | null> {
    try {
      const raw = await swervClient.request<SwervVirtualCard>(
        "GET",
        `/cards/${encodeURIComponent(cardId)}`,
      );
      if (!raw || !raw.id) return null;
      return this.toVirtualCardDTO(raw, cardId);
    } catch (err) {
      console.warn(
        `[Swerv] card ${cardId} was created but could not be read back yet ` +
          `(${err instanceof Error ? err.message : String(err)}) — reporting it as pending`,
      );
      return null;
    }
  }

  private async cardStateCall(
    cardId: string,
    operation: "freeze" | "unfreeze" | "terminate",
  ): Promise<CardStatusDTO> {
    try {
      const res = await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/cards/${encodeURIComponent(cardId)}/${operation}`,
      );
      const accepted = describesAcceptedNotConfirmed(res?.message);
      if (accepted) {
        console.log(
          `[Swerv] ${operation} on ${cardId} was ACCEPTED, not confirmed ("${res?.message}") — ` +
            `leaving it pending for the reconciler`,
        );
      }
      return { cardId, status: intendedStatusAfter(operation), confirmed: !accepted };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (describesAlreadyInTargetState(operation, message)) {
        console.log(
          `[Swerv] ${operation} on ${cardId}: provider reports it is already ` +
            `${intendedStatusAfter(operation)} — treating as settled`,
        );
        return { cardId, status: intendedStatusAfter(operation), confirmed: true };
      }
      throw this.fail(err, `${operation}VirtualCard`);
    }
  }

  private toVirtualCardDTO(raw: SwervVirtualCard, fallbackId: string): VirtualCardDTO {
    const currency = (raw.currency ?? "USD").toUpperCase();
    const secrets = this.readCardSecrets(raw);

    let expiryMonth = secrets?.expiryMonth ?? "";
    let expiryYear = secrets?.expiryYear ?? "";
    if (!expiryMonth || !expiryYear) {
      const split = splitExpiry(raw.expiry);
      if (split) {
        expiryMonth = expiryMonth || split.expiryMonth;
        expiryYear = expiryYear || split.expiryYear;
      }
    }

    const status = mapSwervCardStatus(raw);
    if (status === null) {
      console.warn(
        `[Swerv] card ${raw.id ?? fallbackId} reported an unrecognised status ` +
          `"${raw.status}" (freeze=${raw.freeze}) — treating as pending`,
      );
    }

    const maskedFromProvider = raw.masked_pan?.trim();
    const maskedFromSecrets = maskPan(secrets?.pan);
    const billingAddress = readBillingAddress(raw);

    return {
      cardId: raw.id ?? fallbackId,
      maskedNumber: maskedFromProvider || maskedFromSecrets || "•••• •••• •••• ••••",
      fullCardNumber: secrets?.pan,
      cvv: secrets?.cvv,
      expiryMonth,
      expiryYear,
      cardType: (raw.issuer ?? "").toUpperCase() || "VISA",
      currency,
      balance: fromWireAmount(raw.balance, currency),
      status: status ?? "pending",
      nameOnCard: raw.name_on_card ?? secrets?.nameOnCard ?? "",
      providerRef: raw.id ?? fallbackId,
      isMock: false,
      ...(billingAddress ? { billingAddress } : {}),
    };
  }

  private readCardSecrets(raw: SwervVirtualCard): SwervCardSecrets | null {
    if (raw.encrypted_details) {
      try {
        return decryptCardDetails(raw.encrypted_details, paymentConfig.swerv.businessId);
      } catch (err) {
        console.error(
          `[Swerv] could not decrypt card details for ${raw.id ?? "unknown card"}: ` +
            describeDecryptFailure(err),
        );
      }
    }

    const pan = raw.card_number ? raw.card_number.replace(/\D/g, "") : undefined;
    if (!pan && !raw.cvv) return null;

    const split = splitExpiry(raw.expiry);
    return {
      pan: pan || undefined,
      cvv: raw.cvv || undefined,
      expiryMonth: split?.expiryMonth,
      expiryYear: split?.expiryYear,
      nameOnCard: raw.name_on_card,
    };
  }

  private toCardTransactionDTO(t: SwervCardTransaction): CardTransactionDTO {
    const currency = (t.currency ?? "USD").toUpperCase();
    return {
      id: t.id ?? t.reference ?? "",
      type: mapSwervTransactionType(t.type, t.category),
      amount: fromWireAmount(t.amount, currency),
      currency,
      description: t.description ?? t.merchant_name ?? t.category ?? "Card transaction",
      merchantName: t.merchant_name || undefined,
      date: t.created_at ?? new Date().toISOString(),
      status: mapSwervTransactionStatus(t.status),
      category: nonEmpty(t.category) ?? null,
      reference: nonEmpty(t.reference) ?? null,
      providerTransactionId: exactProviderTransactionId(t.id),
    };
  }

  private toCustomerDTO(raw: SwervCustomer): CustomerDTO {
    return {
      customerId: raw.id ?? "",
      firstName: raw.first_name ?? "",
      lastName: raw.last_name ?? "",
      email: raw.email ?? "",
      status: this.toCustomerStatus(raw),
      cardEligible: this.isCardEligible(raw),
      providerTier: raw.tier,
    };
  }

  private isCardEligible(raw: SwervCustomer): boolean | undefined {
    if (raw.is_blacklisted) return false;

    const status = (raw.status ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    const activeStatuses = new Set(["active", "approved", "verified", "successful"]);
    const failedStatuses = new Set(["failed", "rejected", "declined", "blocked", "suspended"]);
    if (failedStatuses.has(status)) return false;

    const providerTier = parseSwervTier(raw.tier);
    if (providerTier === undefined) return undefined;

    // An approved tier ONE customer can hold a naira card; USD additionally needs tier TWO, which
    // `cardEligibilityFor` checks per currency from the stored provider tier. Only explicit
    // failed/blacklisted states are false; anything unconfirmed stays unknown so polling continues.
    if (providerTier < 1) return undefined;
    if (!activeStatuses.has(status)) return undefined;
    return true;
  }

  private toCustomerStatus(raw: SwervCustomer): CustomerStatus {
    if (raw.is_blacklisted) return "FAILED";
    const s = (raw.status ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    switch (s) {
      case "active":
        return "ACTIVE";
      case "approved":
      case "verified":
      case "successful":
        return "APPROVED";
      case "failed":
      case "rejected":
      case "declined":
      case "blocked":
      case "suspended":
        return "FAILED";
      case "pendingaddress":
        return "PENDING_ADDRESS";
      default:
        return "PENDING";
    }
  }

  private assertMoneyMovementAllowed(operation: string): void {
    if (!paymentConfig.swerv.moneyMovementAllowed) {
      throw new UnsupportedOperationError(
        PROVIDER,
        `${operation} — Swerv card money movement is disabled. The provider call is ` +
          `implemented but PulsePay's ledger, FX and fee rules for Swerv cards are not ` +
          `yet defined. Set SWERV_ALLOW_MONEY_MOVEMENT=true only once they are.`,
      );
    }
  }

  private fail(err: unknown, operation: string): PaymentError {
    const mapped = toPaymentError(err, operation);
    console.error(`[Swerv] ${operation} failed [${mapped.code}]: ${mapped.message}`);
    return mapped;
  }
}
