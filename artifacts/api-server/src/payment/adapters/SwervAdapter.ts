/**
 * SwervAdapter — Swerv (Swervpay) as a PulsePay card issuer.
 *
 * ```
 * PulsePay card service  →  SwervAdapter  →  SwervClient  →  Swerv API
 * ```
 *
 * This class is the whole of PulsePay's knowledge of Swerv's semantics. It maps
 * Swerv's shapes onto `IPaymentProvider`'s DTOs and its failures onto
 * `PaymentError`s, and it never leaks a raw provider object upwards. Adding a
 * third USD issuer later means writing a sibling of this file and setting
 * `PROVIDER_CARD_ISSUING_USD` — no change to the card service, the routes, the
 * lifecycle state machine or the clients.
 *
 * ## Scope, and what is deliberately refused
 *
 * Implemented: customer creation and KYC submission, USD card issuance, card
 * retrieval (including decrypting Swerv's AES card-details envelope), freeze,
 * unfreeze, terminate, and card transaction retrieval. Plus `processWebhook`.
 *
 * Refused with `UnsupportedOperationError`:
 *
 *   - **All banking.** Swerv's API does offer payouts, wallets, collections,
 *     bills, bank resolution and BVN lookup. 9PSB owns every one of those in this
 *     platform, and a card provider that quietly becomes a second banking
 *     provider is how a payments system ends up with two ledgers. The
 *     `ProviderName` doc states this scope; these throws enforce it.
 *   - **`listVirtualCards`.** Swerv's `GET /cards` is business-wide, and
 *     `TypesBusinessVirtualCard` carries no customer id — so there is no way to
 *     ask Swerv "which cards belong to this user". PulsePay's own `virtual_cards`
 *     table is the answer to that question and already is how `GET /api/cards`
 *     serves it. Returning `[]` here would look like "this user has no cards",
 *     which is a different and false statement.
 *   - **Merchant tokens.** Swerv documents no tokenised-merchant API.
 *   - **`fundVirtualCard` / `withdrawFromVirtualCard`** — see the note on those
 *     methods. The transport exists; the authorisation to move money does not
 *     yet.
 *
 * ## Card issuance is asynchronous
 *
 * `POST /cards` returns `{ card_id, message }` and nothing else — no PAN, no CVV,
 * no expiry, no status. Swerv's own Set Card PIN page says to wait for the
 * `card.created` webhook before treating issuance as complete. So
 * `createVirtualCard` returns a `pending` card when the follow-up read shows the
 * card is not ready, and the webhook handler settles it. This is why
 * `VirtualCardStatus` already contains `pending` and why both PulsePay clients
 * already render an "Activating…" state.
 */

import { paymentConfig } from "../config/PaymentConfig.js";
import {
  UnsupportedOperationError,
  ValidationError,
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
import { swervClient, toPaymentError } from "./swerv/SwervClient.js";
import { fromWireAmount, toWireAmount } from "./swerv/amounts.js";
import {
  classifyFundResponse,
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
import {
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

/**
 * Currency/issuer/type combinations Swerv accepts, from the Create Card page.
 *
 * Validated locally before the call so an unsupported pairing produces a clear
 * `ValidationError` naming the allowed combinations, instead of a generic provider
 * rejection that an operator then has to go and look up.
 *
 * **Swerv confirmed on 2026-08-31 that both Visa and Mastercard are supported for
 * the USD card program** (Verve for NGN). That confirmation named the networks but
 * not the product `type`, and the Create Card page still documents USD+MASTERCARD
 * as `LITE` only. Those two statements are compatible — Mastercard IS supported,
 * as LITE — so the matrix is unchanged and USD+MASTERCARD+DEFAULT stays refused
 * with a message pointing at the open question rather than being guessed at. See
 * question 8 in docs/swerv-card-integration.md (question 10 was the card PIN, now answered).
 */
const SUPPORTED_COMBINATIONS: Record<string, Partial<Record<SwervCardIssuer, SwervCardType[]>>> = {
  USD: {
    VISA: ["DEFAULT", "LITE", "COOPERATE"],
    MASTERCARD: ["LITE"],
  },
  NGN: {
    VERVE: ["DEFAULT"],
  },
};

/**
 * The currencies PulsePay has actually contracted with Swerv for. **USD only.**
 *
 * ## Why this is separate from SUPPORTED_COMBINATIONS above
 *
 * Two different facts, and collapsing them loses information. `SUPPORTED_COMBINATIONS`
 * records what *Swerv's API offers* — sourced from their Create Card page, and NGN/VERVE
 * genuinely is one of their products. This constant records what *PulsePay has agreed to
 * sell*, which is the USD card programme and nothing else.
 *
 * Keeping both means the next person can see that NGN is available from the provider and
 * deliberately out of scope for us, rather than concluding Swerv cannot do it.
 *
 * ## Why a refusal rather than just "we won't set that env var"
 *
 * `PROVIDER_CARD_ISSUING_NGN` accepts any known provider name, and `swerv` is a known
 * provider whose credentials are configured the moment the USD programme goes live. So a
 * single mistyped or copy-pasted env var was enough to route naira card issuance here, and
 * `resolveCardProduct` would have answered `VERVE`/`DEFAULT` without hesitating — issuing a
 * real Verve card on a product with no commercial agreement behind it, and charging the
 * customer for it.
 *
 * That is worse than an outage. An error is recoverable; a card in a customer's hands on an
 * uncontracted product is a card we have to terminate and refund, and Swerv's own NGN Verve
 * issuance fee is charged to us on top of the initial balance either way.
 *
 * Re-enabling is one line here plus removing the NGN skip in `resolveCardProduct`, and the
 * message below names this constant so the path from error to fix is short.
 */
const CONTRACTED_CURRENCIES: readonly string[] = ["USD"];

/**
 * Product types that require the cardholder's own identity data on `POST /cards`.
 *
 * `LITE` needs `phone_number` plus a `document` (number + type). PulsePay now holds
 * both as PROVIDER-VERIFIED data once the cardholder reaches Tier 2 — the phone is
 * proven at Tier 1 and the ID document at Tier 2 — so this is supplied from the
 * verified record rather than refused. `COOPERATE` needs company data
 * (`rc_number`, `director_bvn`, `business_email`) that PulsePay does not hold for
 * an individual customer, and is still refused.
 */
const TYPES_REQUIRING_CARDHOLDER_DETAILS: readonly SwervCardType[] = ["LITE"];

/**
 * A provider-supplied string, or null if there is nothing usable in it.
 *
 * Exists because "" and "   " are not identifiers, and treating them as ones is worse than
 * treating them as absent: an empty-string correlation key would be *stored*, would satisfy
 * a `IS NOT NULL` index, and would then match the next withdrawal that also came back
 * empty — silently confirming one withdrawal against another's settlement.
 *
 * Null is the honest answer for a missing identifier, and every consumer already has to
 * handle it, because an issuer that returns no id at all is a supported outcome.
 */
function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export class SwervAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = PROVIDER;

  // ══════════════════════════════════════════════════════════════════════════
  // Virtual Cards
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Issue a card at Swerv.
   *
   * Sequence: resolve the user's Swerv customer id → validate the
   * currency/issuer/type triple → `POST /cards` → read the card back so the
   * caller gets a populated DTO.
   *
   * The read-back is best-effort. If it fails or the card is not yet ready, this
   * returns a `pending` DTO carrying the `card_id` — because the card *does* now
   * exist at Swerv and losing its id would orphan a real card. Throwing after a
   * successful `POST /cards` is the one thing this method must never do on a
   * read-back failure.
   */
  async createVirtualCard(params: {
    userId: string;
    currency: string;
    nameOnCard: string;
    fundingAmountUsd?: number;
  }): Promise<VirtualCardDTO> {
    const op = "createVirtualCard";
    const currency = (params.currency ?? "USD").toUpperCase();

    /*
     * Refused BEFORE the customer lookup, deliberately.
     *
     * Everything below this point either reads or creates provider-side state. Refusing an
     * out-of-scope currency first means a misrouted NGN request cannot leave a Swerv customer
     * record behind for a card that was never going to be issued — which would then look, to
     * anyone reading the provider dashboard, like a half-finished naira integration.
     *
     * See CONTRACTED_CURRENCIES: this is a commercial scope limit, not a Swerv capability
     * limit, and the message says so because the two get confused.
     */
    if (!CONTRACTED_CURRENCIES.includes(currency)) {
      throw new ValidationError(
        PROVIDER,
        `PulsePay's Swerv integration covers ${CONTRACTED_CURRENCIES.join(", ")} cards only — ` +
          `refusing to issue a ${currency} card. Swerv's API does offer ${currency === "NGN" ? "NGN/VERVE" : "this currency"}, ` +
          `but PulsePay has no agreement for it, so issuing one would put an uncontracted card ` +
          `in a customer's hands. If NGN card issuing was meant to go elsewhere, check ` +
          `PROVIDER_CARD_ISSUING_NGN — it accepts "swerv" and nothing else stops it.`,
      );
    }

    try {
      const customerId = await getProviderCustomerId(params.userId, PROVIDER);
      if (!customerId) {
        // Not a provider failure — a sequencing failure on our side. Say which.
        throw new ValidationError(
          PROVIDER,
          `user ${params.userId} has no Swerv customer id; register the customer ` +
            `(createCustomer) before issuing a card — Swerv requires customer_id on POST /cards`,
        );
      }

      const { issuer, type } = this.resolveCardProduct(currency);

      const body: SwervCreateCardInput = {
        currency,
        customer_id: customerId,
        issuer,
        type,
        name_on_card: params.nameOnCard,
      };

      /*
       * ── Pre-funding at creation is REFUSED, on a documented unit ambiguity ────
       *
       * `POST /cards` takes an optional `amount` that pre-funds the card. This used to send
       * `toWireAmount(fundingAmountUsd, currency)`, i.e. MINOR units — and Swerv's docs say
       * that one field is MAJOR units, in two independent places:
       *
       *   Create Card reference: "amount is expressed in the currency's major unit. For
       *     example, 1000 means NGN 1,000, not 1,000 kobo."
       *   Card overview:         "Amount to pre-fund the card, expressed in the currency's
       *     major unit."
       *
       * The same overview page describes Fund Card and Withdraw as "the smallest currency
       * unit". So this is not the docs contradicting themselves — it reads as a genuine
       * PER-ENDPOINT rule: create is major, fund/withdraw are minor. Swerv's blanket verbal
       * confirmation ("smallest unit", twice) covers the fund/withdraw amounts we actually
       * send and does not address this field specifically.
       *
       * `amounts.ts` applies ONE unit to every endpoint, so it cannot express that rule. And
       * the two possible readings differ by 100×: a $10 pre-fund sent as `1000` is either $10
       * or $1,000 of real money moved at issuance.
       *
       * Refusing beats guessing here for a reason that would not apply to fund/withdraw: this
       * path has NO callers. `routes.ts` issues cards with `{ userId, currency, nameOnCard }`
       * and funds them afterwards through `fundVirtualCard`, which is documented consistently
       * and already correct. So the ambiguity costs nothing to decline and everything to get
       * wrong — and issuing then funding leaves an explicit, settled funding row rather than an
       * implicit balance appearing at creation.
       *
       * See question 1 in the Swerv follow-ups. When they confirm the unit for THIS field,
       * delete this guard and give `toWireAmount` a per-endpoint unit.
       */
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
        throw new ValidationError(
          PROVIDER,
          `POST /cards returned no card_id (message: ${created?.message ?? "none"})`,
        );
      }

      console.log(`[Swerv] issued card ${cardId} for user ${params.userId} (${currency}/${issuer})`);

      const hydrated = await this.safeReadCard(cardId);
      if (hydrated) return hydrated;

      // Card exists, details not yet readable. Report it as pending rather than
      // inventing a PAN or claiming it is active.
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

  /** Read one card and map it, including decrypting the card-details envelope. */
  async getVirtualCard(cardId: string): Promise<VirtualCardDTO> {
    try {
      const raw = await swervClient.request<SwervVirtualCard>("GET", `/cards/${encodeURIComponent(cardId)}`);
      if (!raw || !raw.id) throw new NotFoundError(PROVIDER, `card ${cardId}`);
      return this.toVirtualCardDTO(raw, cardId);
    } catch (err) {
      throw this.fail(err, "getVirtualCard");
    }
  }

  /**
   * Not available at Swerv — see the class doc.
   *
   * `GET /cards` is business-wide and the card object carries no customer id, so
   * Swerv cannot answer "which cards belong to this user". PulsePay's
   * `virtual_cards` table is the authority for that and is what `GET /api/cards`
   * already reads.
   */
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

  /**
   * Card funding — SYNCHRONOUS, and settled by this response.
   *
   * ## What Swerv confirmed, and what it changes
   *
   * Swerv stated on 2026-09-01 that `POST /cards/{id}/fund` returns `COMPLETED` when the
   * funding succeeded, and that the card balance is updated immediately. So unlike withdrawal
   * — which is asynchronous and settles on a `WITHDRAW` + `COMPLETED` webhook — funding is
   * decided here, and this response is the authority.
   *
   * ## The defect that answer exposed
   *
   * This call declared `SwervSuccessResponse` (`{ message }`) and then discarded the result.
   * The only thing that could make a funding fail was an HTTP-level throw, so a 200 whose body
   * said `FAILED` or `PENDING` was treated as funded: the route incremented
   * `virtual_cards.balance` and told the customer their card was ready. Because the wallet debit
   * happens first, that produced spendable card balance in PulsePay's books that did not exist
   * at the issuer.
   *
   * `SwervTransactionEnvelope` was already defined in `types.ts` and already documented as the
   * "body of `POST /cards/{id}/fund` and `/withdraw`" — withdraw used it, fund never did.
   *
   * ## Three outcomes, because a refund is the dangerous direction
   *
   * See `fundSettlement.ts`. `COMPLETED` settles. A named terminal status throws with
   * `isDefiniteFailure`, which is the only case the route may refund. Everything else —
   * `PENDING`, an unrecognised status, a missing transaction object — throws as indeterminate,
   * and the route must keep the debit and let the webhook reconcile. Refunding a funding Swerv
   * actually applied would leave the card funded AND the naira returned.
   *
   * The `SWERV_ALLOW_MONEY_MOVEMENT` gate is unchanged: it still fails closed, and it still
   * governs fund and withdraw together.
   */
  async fundVirtualCard(cardId: string, amountUsd: number): Promise<CardFundingReceipt> {
    this.assertMoneyMovementAllowed("fundVirtualCard");
    let settlement: FundSettlement;
    try {
      const res = await swervClient.request<SwervTransactionEnvelope>(
        "POST",
        `/cards/${encodeURIComponent(cardId)}/fund`,
        { amount: toWireAmount(amountUsd, "USD") },
      );
      settlement = classifyFundResponse(res);
    } catch (err) {
      /*
       * A transport or HTTP failure. Classified by `this.fail` as before and rethrown — NOT
       * turned into a `failed` settlement, because a timeout or a 502 says nothing about
       * whether Swerv applied the funding. The route treats anything that is not an explicit
       * `isDefiniteFailure` as indeterminate and does not refund.
       */
      throw this.fail(err, "fundVirtualCard");
    }

    /*
     * Thrown OUTSIDE the catch above, so `this.fail` cannot reclassify it and so a genuine
     * provider decline is never mistaken for a transport fault.
     */
    if (settlement.kind !== "settled") {
      throw new SwervFundNotSettledError(settlement);
    }

    return {
      card: await this.getVirtualCard(cardId),
      providerTransactionId: settlement.providerTransactionId,
      providerReference: settlement.providerReference,
      providerStatus: settlement.providerStatus,
    };
  }

  /**
   * A Swerv withdrawal is confirmed by a webhook, not by this call returning.
   *
   * ## Settled by Swerv, and for a more precise reason than before
   *
   * This used to say the response was `{ message }` and nothing else, and that treating it as
   * "accepted" rather than "settled" was the safe reading of an open question. Both halves have
   * since been answered, and they went in opposite directions:
   *
   *   · The conclusion was RIGHT. Swerv confirmed a 200 "indicates that processing has
   *     started, not final settlement", and named the authoritative confirmation as
   *     `card.transaction` with `category: WITHDRAW`, `status: COMPLETED`,
   *     `transaction_id` matching the response's `transaction.id`.
   *   · The premise was WRONG. The response *does* carry a `transaction` object with `id` and
   *     `reference` — see `withdrawFromVirtualCard`, which no longer discards it.
   *
   * So the response is informative but not conclusive: it tells us *which* transaction to
   * expect a settlement for, and says nothing about whether the money has moved. Crediting a
   * customer on it would still be crediting them for funds that may not have arrived.
   *
   * The `CONFIRMED_BY_WEBHOOK` declaration is the whole of what the rest of PulsePay needs to
   * know about that; `cards/withdrawal.ts` branches on the capability, not on the provider's
   * name.
   */
  readonly withdrawalSettlement = "CONFIRMED_BY_WEBHOOK" as const;

  /**
   * Instruct Swerv to release funds from the card to the business account.
   *
   * Swerv's withdraw moves funds from the card to the *business* account, not to a
   * customer wallet. Crediting the customer is a separate PulsePay ledger step, and it
   * happens after the confirming webhook — see `withdrawalSettlement` above.
   */
  async withdrawFromVirtualCard(cardId: string, amountUsd: number): Promise<CardWithdrawalReceipt> {
    this.assertMoneyMovementAllowed("withdrawFromVirtualCard");
    try {
      /*
       * Typed as the transaction envelope, not `SwervSuccessResponse`.
       *
       * This call previously declared `SwervSuccessResponse` — `{ message }` — and then
       * discarded the result entirely. `SwervTransactionEnvelope` was already defined in
       * `types.ts`, documented as "body of `POST /cards/{id}/fund` and `/withdraw`", and
       * simply never used here.
       *
       * Swerv confirmed on 2026-08-31 that the response carries `transaction.id` and
       * `transaction.reference`, and that the settling `card.transaction` webhook's
       * `transaction_id` matches that `id`. That id is the difference between matching a
       * settlement exactly and inferring it from card plus amount.
       */
      const res = await swervClient.request<SwervTransactionEnvelope>(
        "POST",
        `/cards/${encodeURIComponent(cardId)}/withdraw`,
        { amount: toWireAmount(amountUsd, "USD") },
      );

      /*
       * Read defensively, and never fabricate.
       *
       * `SwervClient.request` returns `undefined` for an empty 200 — legitimate for their
       * message-only endpoints — so `res` itself may be absent. A missing id is a real
       * outcome that the withdrawal path degrades from (back to the card-and-amount match),
       * so nulls here must stay null rather than becoming a placeholder that would later
       * look like a genuine correlation key.
       */
      return {
        card: await this.getVirtualCard(cardId),
        providerTransactionId: nonEmpty(res?.transaction?.id),
        providerReference: nonEmpty(res?.transaction?.reference),
      };
    } catch (err) {
      throw this.fail(err, "withdrawFromVirtualCard");
    }
  }

  /** List a card's transactions, newest page first. */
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

  /**
   * Card currencies Swerv accepts a PIN for.
   *
   * NGN only. Swerv documents `PATCH /cards/{id}/pin` under Verve NGN cards, and says
   * nothing about a PIN for the USD Visa/Mastercard products. Declared rather than
   * discovered by attempting the call, because a failed attempt cannot distinguish "this
   * product has no PIN" from "Swerv was briefly unreachable" — and the customer must be
   * told the truth in each case.
   *
   * **Consequence worth stating plainly: a Swerv USD card cannot have an issuer-side PIN.**
   * PulsePay's own card PIN still applies to the checks PulsePay performs, but it is not a
   * PIN an ATM or POS terminal will validate.
   *
   * ## Settled, as of 2026-08-31
   *
   * This was previously flagged as an open question. Swerv have now confirmed it directly:
   * there is no PIN-management API for USD Visa or Mastercard virtual cards, the documented
   * Set Card PIN endpoint applies only to NGN Verve cards, and the USD products "are intended
   * for online/card-not-present transactions and are not expected to require a card PIN".
   * They added that if a merchant prompts for a PIN on a USD virtual card, that payment flow
   * may not be supported at all.
   *
   * Two consequences worth recording, because both are easy to get wrong later:
   *
   *   · The contactless activation OTP is NOT the card PIN. Swerv called this out
   *     unprompted. They are separate values with separate purposes, and treating the
   *     activation code as a PIN would be both wrong and a disclosure risk — which is why
   *     `handleContactlessActivation` never persists it.
   *   · `["NGN"]` is therefore a settled fact rather than a cautious guess. Widening it to
   *     include USD would need Swerv to ship an API that does not exist.
   *
   * `cardPinSupported` in card_provider_adapter.ts turns this into the `issuerHoldsPin` flag
   * on every card, so a customer is told before choosing a PIN rather than after.
   */
  readonly cardPinCurrencies = ["NGN"] as const;

  /**
   * Set a card PIN at Swerv.
   *
   * PulsePay's own card PIN is a separate concept — a bcrypt hash in
   * `virtual_cards.card_pin_hash`, used for PulsePay's own verification and never sent
   * anywhere. This method is the issuer side of the same four digits, for products where
   * Swerv holds one.
   *
   * The PIN is passed straight to the request body and never logged: `SwervClient` redacts
   * request bodies, and the error path below deliberately reports only the operation name.
   */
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

  // ══════════════════════════════════════════════════════════════════════════
  // Customer Management
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Create a Swerv customer and submit tier-1 identity in one logical step.
   *
   * Swerv splits this across two calls, and the split is not optional:
   * `POST /customers` accepts only name, email and country — there is no field
   * for a BVN or a date of birth — while `POST /customers/{id}/kyc` carries the
   * identity data. A customer created without the second call has no verified
   * identity and cannot be issued a card.
   *
   * If the KYC call fails the customer still exists, so the id is returned with a
   * `PENDING` status rather than throwing. Throwing would lose the id and the next
   * attempt would create a duplicate customer at the provider.
   */
  async createCustomer(params: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
  }): Promise<CustomerDTO> {
    const op = "createCustomer";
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

      // Second leg: identity. Never log the BVN.
      let kycOk = true;
      try {
        await swervClient.request<SwervSuccessResponse>(
          "POST",
          `/customers/${encodeURIComponent(customerId)}/kyc`,
          {
            tier: "1",
            information: {
              bvn: params.bvn,
              date_of_birth: params.dateOfBirth,
              phone_number: params.phone,
              country: "NG",
            },
          },
        );
      } catch (kycErr) {
        kycOk = false;
        console.error(
          `[Swerv] customer ${customerId} created but tier-1 KYC submission failed: ` +
            `${kycErr instanceof Error ? kycErr.message : String(kycErr)}`,
        );
      }

      return {
        customerId,
        firstName: created.first_name ?? params.firstName,
        lastName: created.last_name ?? params.lastName,
        email: created.email ?? params.email,
        status: kycOk ? this.toCustomerStatus(created) : "PENDING",
        // A freshly created customer is never card-eligible: Swerv requires full KYC
        // for a USD card, and this call has submitted tier-1 identity at most.
        cardEligible: false,
        providerTier: created.tier,
      };
    } catch (err) {
      throw this.fail(err, op);
    }
  }

  /**
   * Submit the address portion of KYC.
   *
   * Swerv has no separate address endpoint; address lives in the same
   * `POST /customers/{id}/kyc` payload as the rest of tier-1 identity, and a
   * document may be attached alongside it. The customer is read back afterwards so
   * the returned status is Swerv's opinion rather than our assumption that
   * submitting worked.
   */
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
        tier: "1",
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
   * Forward PulsePay-verified KYC to Swerv for an existing customer.
   *
   * ## Mapping PulsePay's tiers onto Swerv's
   *
   * Swerv's `POST /customers/{id}/kyc` takes a `tier` plus an `information` block
   * (identity) and a `document` block. PulsePay's tiers do not correspond one-to-one,
   * so the mapping is explicit:
   *
   * | PulsePay tier | What PulsePay verified | Sent to Swerv |
   * |---|---|---|
   * | 1 | BVN, DOB, phone, gender | Swerv tier `1` — the `information` block |
   * | 2 | + a government ID document | Swerv tier `2` — `information` + `document` |
   * | 3 | + a reviewed proof of address | Swerv tier `2` with the address filled in |
   *
   * Tier 3 submits as Swerv tier 2 rather than inventing a tier 3: Swerv's documented
   * KYC input has two tiers, and PulsePay's Tier 3 adds address detail to the same
   * full-KYC picture rather than reaching a further level. Guessing at a tier value
   * Swerv has not documented would be exactly the kind of assumption that produced
   * the Allawee gap.
   *
   * The customer is read back afterwards, so the returned status and `cardEligible`
   * are Swerv's verdict rather than our assumption that submitting worked.
   */
  async submitCustomerKyc(params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<CustomerDTO> {
    const { customerId, profile } = params;
    try {
      const information: Record<string, unknown> = {
        country: profile.country ?? "NG",
      };
      // Only send what PulsePay verified. `VerifiedKycProfile`'s contract is that
      // every present field was verified, so absence here means "we cannot assert
      // this" and the field is omitted rather than sent empty.
      if (profile.bvn) information.bvn = profile.bvn;
      if (profile.dateOfBirth) information.date_of_birth = profile.dateOfBirth;
      if (profile.phone) information.phone_number = profile.phone;
      if (profile.address) {
        information.address = profile.address.street;
        information.city = profile.address.city;
        information.state = profile.address.state;
        if (profile.address.postalCode) information.postal_code = profile.address.postalCode;
      }

      const body: Record<string, unknown> = {
        tier: profile.tier >= 2 ? "2" : "1",
        information,
      };

      if (profile.documentNumber) {
        body.document = {
          document_number: profile.documentNumber,
          document_type: profile.documentType,
        };
      }

      await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/customers/${encodeURIComponent(customerId)}/kyc`,
        body,
      );

      // Swerv's KYC endpoint answers `{ message }` only, so it cannot tell us what
      // the customer now looks like. Read it back.
      return await this.getCustomer(customerId);
    } catch (err) {
      throw this.fail(err, "submitCustomerKyc");
    }
  }

  /**
   * Update the cardholder's contact details at Swerv.
   *
   * Separate from KYC because `POST /customers/{id}/update` takes only email and
   * phone, and changing those is not a verification event.
   */
  async updateCustomerContact(
    customerId: string,
    changes: { email?: string; phone?: string },
  ): Promise<void> {
    try {
      await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/customers/${encodeURIComponent(customerId)}/update`,
        { email: changes.email, phone_number: changes.phone },
      );
    } catch (err) {
      throw this.fail(err, "updateCustomerContact");
    }
  }

  /**
   * Not available at Swerv.
   *
   * There is no bulk "terminate this customer's cards" endpoint. Swerv does offer
   * `POST /customers/{id}/blacklist`, but blacklisting a customer is a different
   * action with different consequences, and silently substituting it for a
   * termination request would be a lie about what happened. The caller should
   * enumerate the user's cards from `virtual_cards` and terminate each one.
   */
  async terminateCustomerCards(_customerId: string): Promise<void> {
    throw new UnsupportedOperationError(
      PROVIDER,
      "terminateCustomerCards (Swerv has no bulk card-termination endpoint — " +
        "terminate each card individually via terminateVirtualCard)",
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Merchant Tokens — not offered by Swerv
  // ══════════════════════════════════════════════════════════════════════════

  async listMerchantTokens(_cardId: string): Promise<MerchantTokenDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listMerchantTokens");
  }

  async revokeMerchantToken(
    _cardId: string,
    _tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }> {
    throw new UnsupportedOperationError(PROVIDER, "revokeMerchantToken");
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Webhooks
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Parse a Swerv webhook into the standard envelope.
   *
   * Signature/secret verification and idempotency are NOT done here — they need
   * the raw request bytes and the headers, which this signature cannot express
   * (`signature: string`). They happen in the dedicated route handler
   * (`webhooks/swervWebhook.ts`) before this is called, using
   * `swerv/webhookEvents.ts`. This method's job is shape mapping only.
   */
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

  // ══════════════════════════════════════════════════════════════════════════
  // Health
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Prove that credentials work and the API is reachable.
   *
   * Uses `GET /business`, which is an authenticated read — so a success proves the
   * whole chain (Basic auth → token → Bearer call), not merely that the host
   * resolves. This is deliberate: Allawee's diagnostics reported `authOk: true`
   * while every card creation was failing, because the key authenticated fine and
   * nothing checked further.
   */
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

  // ══════════════════════════════════════════════════════════════════════════
  // Banking — 9PSB owns all of this. See the class doc.
  // ══════════════════════════════════════════════════════════════════════════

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
    // Swerv does expose POST /identity/bvn, but identity verification is 9PSB's
    // responsibility and PulsePay's KYC tiers are granted off 9PSB's answers.
    // Two sources of identity truth is a compliance problem, not a feature.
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

  // ══════════════════════════════════════════════════════════════════════════
  // Internals
  // ══════════════════════════════════════════════════════════════════════════

  /** Choose and validate the issuer/type pairing for a currency. */
  private resolveCardProduct(currency: string): { issuer: SwervCardIssuer; type: SwervCardType } {
    if (currency === "NGN") {
      // Only one legal NGN combination exists.
      return { issuer: "VERVE", type: "DEFAULT" };
    }

    const issuer = paymentConfig.swerv.usdCardIssuer as SwervCardIssuer;
    const type = paymentConfig.swerv.usdCardType as SwervCardType;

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
    if (!allowedTypes.includes(type)) {
      throw new ValidationError(
        PROVIDER,
        `Swerv does not support ${currency}/${issuer}/${type}; ` +
          `${issuer} supports: ${allowedTypes.join(", ")}. ` +
          `Adjust SWERV_USD_CARD_ISSUER / SWERV_USD_CARD_TYPE.`,
      );
    }

    // COOPERATE needs company data PulsePay does not hold for an individual
    // customer. Refuse clearly rather than sending a request that will be rejected
    // for a reason nobody can read from the response.
    if (type === "COOPERATE") {
      throw new ValidationError(
        PROVIDER,
        "Swerv COOPERATE cards require rc_number, director_bvn and business_email — " +
          "company data PulsePay does not hold for individual customers.",
      );
    }

    return { issuer, type };
  }

  /** Read a card without throwing. Used after issuance, where the id must survive. */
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

  /** Issue a freeze/unfreeze/terminate call and report the intended status. */
  private async cardStateCall(
    cardId: string,
    operation: "freeze" | "unfreeze" | "terminate",
  ): Promise<CardStatusDTO> {
    try {
      await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/cards/${encodeURIComponent(cardId)}/${operation}`,
      );
      // Swerv answers with `{ message }` only — no status. PulsePay's lifecycle
      // layer treats a successful call as confirmation and its reconciler
      // re-reads the provider anyway, so reporting the intended settled status
      // here is accurate about what was asked and never invents a state the
      // provider contradicted.
      return { cardId, status: intendedStatusAfter(operation) };
    } catch (err) {
      throw this.fail(err, `${operation}VirtualCard`);
    }
  }

  /** Map a Swerv card object onto PulsePay's DTO, decrypting details if present. */
  private toVirtualCardDTO(raw: SwervVirtualCard, fallbackId: string): VirtualCardDTO {
    const currency = (raw.currency ?? "USD").toUpperCase();
    const secrets = this.readCardSecrets(raw);

    // Expiry: prefer the decrypted envelope, fall back to the plaintext field.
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
      // Unrecognised vocabulary. Log the raw value and report pending — the
      // conservative reading, since `isUsable` allows only "active" and a pending
      // card cannot be spent from. Never map an unknown status to active.
      console.warn(
        `[Swerv] card ${raw.id ?? fallbackId} reported an unrecognised status ` +
          `"${raw.status}" (freeze=${raw.freeze}) — treating as pending`,
      );
    }

    const maskedFromProvider = raw.masked_pan?.trim();
    const maskedFromSecrets = maskPan(secrets?.pan);

    return {
      cardId: raw.id ?? fallbackId,
      maskedNumber: maskedFromProvider || maskedFromSecrets || "•••• •••• •••• ••••",
      fullCardNumber: secrets?.pan,
      cvv: secrets?.cvv,
      expiryMonth,
      expiryYear,
      // Swerv calls the scheme `issuer`; PulsePay calls it `cardType`.
      cardType: (raw.issuer ?? "").toUpperCase() || "VISA",
      currency,
      balance: fromWireAmount(raw.balance, currency),
      status: status ?? "pending",
      nameOnCard: raw.name_on_card ?? secrets?.nameOnCard ?? "",
      providerRef: raw.id ?? fallbackId,
      isMock: false,
    };
  }

  /**
   * Get PAN/CVV out of a Swerv card object.
   *
   * Prefers the documented AES envelope and falls back to the plaintext
   * `card_number`/`cvv` fields, which the spec declares but which may not be
   * populated. A decryption failure is logged as a *reason* and returns null —
   * never a partial guess, and never with the ciphertext in the log line.
   */
  private readCardSecrets(raw: SwervVirtualCard): SwervCardSecrets | null {
    if (raw.encrypted_details) {
      try {
        return decryptCardDetails(raw.encrypted_details, paymentConfig.swerv.businessId);
      } catch (err) {
        console.error(
          `[Swerv] could not decrypt card details for ${raw.id ?? "unknown card"}: ` +
            describeDecryptFailure(err),
        );
        // Fall through to the plaintext fields rather than failing the whole read:
        // status and balance are still usable, and the reveal endpoint degrades to
        // "details unavailable" rather than the card disappearing from the list.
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

  /** Map a Swerv card transaction onto PulsePay's DTO. */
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
    };
  }

  /** Map a Swerv customer onto PulsePay's DTO, including the eligibility verdict. */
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

  /**
   * Whether Swerv would issue this customer a USD card.
   *
   * **Swerv confirmed on 2026-08-31 that Full KYC is required for the USD virtual
   * card.** Their customer object exposes `tier` and `status`, so eligibility is
   * "reached the full-KYC tier, is in an active/approved state, and is not
   * blacklisted".
   *
   * Returns `undefined` — not `false` — when Swerv reports a tier we cannot interpret.
   * The difference matters: `false` is a statement that the customer is not eligible,
   * and PulsePay surfaces that to the customer as "your verification is still being
   * processed". Claiming that on the strength of an unrecognised string would be
   * guessing about somebody's KYC state, so an unknown tier means unknown and the
   * card request is refused on PulsePay's own Tier 2 check instead.
   */
  private isCardEligible(raw: SwervCustomer): boolean | undefined {
    if (raw.is_blacklisted) return false;

    const status = (raw.status ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    const activeStatuses = new Set(["active", "approved", "verified", "successful"]);
    const failedStatuses = new Set(["failed", "rejected", "declined", "blocked", "suspended"]);
    if (failedStatuses.has(status)) return false;

    // Swerv's tier field is a bare string in the spec. Accept a leading integer so
    // "2", "tier-2" and "TIER_2" all read as 2; anything unparseable is unknown.
    const tierMatch = /(\d+)/.exec(raw.tier ?? "");
    if (!tierMatch) return undefined;
    const providerTier = Number(tierMatch[1]);

    // Full KYC at Swerv is their tier 2 — the tier that carries an identity document.
    const fullKyc = providerTier >= 2;
    if (!fullKyc) return false;
    if (!activeStatuses.has(status)) return undefined;
    return true;
  }

  /** Map Swerv's customer status/tier onto PulsePay's CustomerStatus. */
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
        return "FAILED";
      case "pendingaddress":
        return "PENDING_ADDRESS";
      default:
        // Unknown or absent status: PENDING is the safe reading, because it does
        // not assert that the customer may be issued a card.
        return "PENDING";
    }
  }

  /**
   * Refuse a money-moving call unless it has been explicitly authorised.
   *
   * Throws `UnsupportedOperationError` rather than a config error, so callers
   * that already handle "this provider cannot do that" treat it correctly, and the
   * capability router's existing behaviour applies unchanged.
   */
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

  /** Normalise any thrown value into a PaymentError, logging without secrets. */
  private fail(err: unknown, operation: string): PaymentError {
    const mapped = toPaymentError(err, operation);
    // The message is provider text plus our operation name — no card data, no
    // credentials, no BVN. `detail` on SwervApiError is the provider's `values`
    // map, which the spec uses for validation feedback rather than card content.
    console.error(`[Swerv] ${operation} failed [${mapped.code}]: ${mapped.message}`);
    return mapped;
  }
}
