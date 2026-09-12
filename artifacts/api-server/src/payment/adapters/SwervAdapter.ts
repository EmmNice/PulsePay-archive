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
import { exactProviderTransactionId } from "../providerTransactionId.js";
import { swervClient, toPaymentError } from "./swerv/SwervClient.js";
import { fromWireAmount, toWireAmount } from "./swerv/amounts.js";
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
 * Swerv's KYC tier, which they report as an ENGLISH WORD.
 *
 * ## The bug this fixes, and why it was so hard to see
 *
 * `isCardEligible` used to read the tier with `/(\d+)/`, documented as accepting "2", "tier-2" and
 * "TIER_2". Swerv sends none of those. A fully verified customer reads back as:
 *
 *     { "status": "APPROVED", "tier": "TWO" }
 *
 * There is no digit in `"TWO"`, so the match failed, eligibility returned `undefined`, and
 * `provider_customers.card_eligible` stayed null. `cardEligibilityFor` then reported
 * `ISSUER_KYC_PENDING` — "we're still verifying your details" — permanently.
 *
 * So the customer was APPROVED at the issuer, at the required tier, with every field verified, and
 * PulsePay could not tell. Nothing retried into a fix because nothing was failing: every call
 * succeeded and the answer was simply unreadable. It looked like a KYC problem for hours and was a
 * string-parsing problem.
 *
 * Their `KycTier` enum accepts only `"FULL"` on the way IN — see `SWERV_KYC_TIER` — while the
 * customer object reports `ONE` / `TWO` / `THREE` on the way OUT. The asymmetry is theirs, and this
 * is the one place that has to know about it.
 *
 * ## Still `undefined` for anything genuinely unrecognised
 *
 * Unchanged, and the reason is unchanged: `false` asserts that a customer is not eligible, and
 * guessing that from a string nobody has seen before is a claim about somebody's KYC state. Digits
 * are still accepted, so if Swerv ever switches to `"2"` this keeps working.
 */
export function parseSwervTier(tier: string | null | undefined): number | undefined {
  const raw = (tier ?? "").trim().toLowerCase();
  if (!raw) return undefined;

  // A digit anywhere wins — covers "2", "tier-2", "TIER_2" and a future numeric change.
  const digits = /(\d+)/.exec(raw);
  if (digits) return Number(digits[1]);

  // The words Swerv actually sends. Matched on the word, so "TIER_TWO" and "tier two" also read.
  const WORDS: Record<string, number> = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  };
  for (const [word, value] of Object.entries(WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(raw.replace(/[_-]+/g, " "))) return value;
  }
  return undefined;
}

/**
 * The currencies PulsePay has actually contracted with Swerv for. **USD and NGN.**
 *
 * ## Why this is separate from SUPPORTED_COMBINATIONS above
 *
 * Two different facts, and collapsing them loses information. `SUPPORTED_COMBINATIONS`
 * records what *Swerv's API offers*. This constant records what *PulsePay has agreed to
 * sell*. They agree today, but they are not the same statement and a future product Swerv
 * ships is not automatically one we may issue.
 *
 * ## NGN was added 2026-09-07
 *
 * Swerv became PulsePay's naira card provider, on their Verve product, priced at ₦2,500
 * (`DEFAULT_CARD_ISSUANCE_FEE_NGN`). Before that this list held USD alone and the refusal
 * below fired for naira, because the previous issuer had retired and no naira agreement existed — a
 * mistyped `PROVIDER_CARD_ISSUING_NGN` was otherwise enough to put an uncontracted card in a
 * customer's hands and charge them for it.
 *
 * The guard is kept rather than deleted, because that reasoning still holds for every
 * currency Swerv offers and PulsePay has not bought. `resolveCardProduct` answers
 * VERVE/DEFAULT for NGN, which is the only combination Swerv's API accepts for naira, so
 * there is nothing for the customer to choose and no way to ask for a different naira scheme.
 */
const CONTRACTED_CURRENCIES: readonly string[] = ["USD", "NGN"];

/**
 * The only value Swerv's `enum.KycTier` accepts on `POST /customers/{id}/kyc`.
 *
 * A constant rather than an inline literal so the measurement behind it has somewhere to live, and
 * so a future reader who assumes it should be derived from PulsePay's tier finds the reason it is
 * not. See the note on `submitCustomerKyc`: every numeric and `TIER_n` form is rejected outright.
 */
const SWERV_KYC_TIER = "FULL";

/**
 * The pre-funding amount sent on `POST /cards`.
 *
 * ── WHY A NUMBER IS SENT AT ALL, HAVING PREVIOUSLY BEEN REFUSED ──────────────
 *
 * This field used to be omitted deliberately, on a documented unit ambiguity: Swerv's Create Card
 * reference calls `amount` the currency's MAJOR unit, while their Fund and Withdraw endpoints use
 * the smallest unit, and `amounts.ts` applies one unit to every endpoint. Sending a $10 pre-fund
 * under the wrong reading moves either $10 or $1,000, so refusing beat guessing.
 *
 * That reasoning was sound and its conclusion was still wrong, because the field is not optional:
 *
 *     POST /cards  { … no amount … }  →  500 {"message":"Key: 'CreateCardInput.Amount' Error:
 *                                              Field validation for 'Amount' failed on the 'gt' tag"}
 *     POST /cards  { …, "amount": 0 }  →  the same
 *     POST /cards  { …, "amount": 1 }  →  past validation
 *
 * `gt` means strictly greater than zero. So omitting it did not decline a risky option — it made
 * card issuance impossible, which is the state the operator was looking at.
 *
 * ── WHY THE MINIMUM, AND WHY THAT DISSOLVES THE AMBIGUITY ────────────────────
 *
 * PulsePay does not use this field's feature. `routes.ts` issues a card and funds it afterwards
 * through `fundVirtualCard`, whose unit is documented consistently and already correct. So the
 * only requirement is to satisfy a validator that wants a positive number.
 *
 * Sending the smallest positive value makes the unit question financially irrelevant: `1` is either
 * $1.00 or $0.01 depending on which reading is right, and that is the entire exposure. The 100×
 * error the old guard was protecting against only existed because the value being sent was the
 * customer's actual funding amount. Send the minimum instead of the meaningful figure and the risk
 * goes with it — the pre-funded cent or dollar is then topped up by the funding call that follows.
 *
 * Deliberately NOT routed through `toWireAmount`: that helper applies the account-wide unit, and
 * the point here is that this value is unit-agnostic by being as small as it can be.
 */
const SWERV_CARD_CREATION_MINIMUM_AMOUNT = 1;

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

/*
 * ── KNOWN GAP: nothing reads the constant above ───────────────────────────────
 *
 * `createVirtualCard` does not send `phone_number` or `document`, so the constant records a
 * requirement the code does not satisfy. That was harmless while the default was VISA/DEFAULT and is
 * not any more: the default is now MASTERCARD, which Swerv only issues as LITE.
 *
 * It is stated rather than fixed, deliberately, and this is the evidence for why. Probed against the
 * live sandbox: `POST /cards` with `type: LITE` and NO phone or document returns 200 and a card id,
 * exactly as it does with them — so their validator does not enforce it at request time. Every card in
 * that sandbox then fails asynchronously regardless of issuer, type, currency, amount or whether the
 * details were sent, which means there is currently no way to observe whether LITE genuinely needs
 * them.
 *
 * Building it blind would mean threading the verified profile into an adapter that deliberately holds
 * no database access, to satisfy a requirement we cannot confirm exists. The measurement to make first
 * is Swerv's: once a card in their sandbox reaches ACTIVE, issue one LITE card without these fields. If
 * it succeeds, delete this constant. If it fails, `submitCustomerKyc` already proves PulsePay holds both
 * values — the phone is verified at Tier 1 and the document at Tier 2 — so supplying them is a wiring
 * job, not a data-collection one.
 */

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
    network?: string;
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
        // Not a provider failure — a sequencing failure on our side. Say which.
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
        /*
         * REQUIRED, and not optional as the previous version of this file assumed. Swerv validates
         * it with `gt`, so an omitted or zero amount fails before the request is looked at:
         *
         *     "Key: 'CreateCardInput.Amount' Error:Field validation for 'Amount' failed on the 'gt' tag"
         *
         * The minimum is sent on purpose — see SWERV_CARD_CREATION_MINIMUM_AMOUNT for why that also
         * disposes of the major/minor unit ambiguity this field used to be refused over. Funding
         * proper happens afterwards through `fundVirtualCard`, which is already correct.
         */
        amount: SWERV_CARD_CREATION_MINIMUM_AMOUNT,
      };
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
  /**
   * Fund a card, in the CARD's own currency.
   *
   * The currency is a parameter because it decides the wire amount, and it used to be the
   * literal `"USD"`. That was survivable only because `SWERV_AMOUNT_UNIT` is `major` on this
   * account, which makes `toWireAmount` the identity — so the hardcoding was a latent
   * hundred-fold error waiting for the day somebody set the unit to `minor`, at which point
   * every naira funding would have been off by 100 in a way no test covered.
   *
   * PROVIDER VERIFIED 2026-09-09 on a fresh sandbox NGN/Verve card: `{"amount":500}` moved the
   * balance from 1 to 501, so this field is the currency's MAJOR unit for NGN. USD fundings on
   * the live sandbox card behave the same way. One endpoint, one shape, both currencies.
   */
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
      /*
       * Before giving up on it: PROCESSING is what this endpoint actually returns, so an
       * indeterminate answer here is the ORDINARY case, not the exception. Ask the card's own
       * ledger whether it has landed. See `confirmFundingInLedger` for why this is a proof and
       * not a relaxation of the settled standard.
       *
       * `failed` is excluded deliberately — the issuer has named a terminal refusal, the route
       * is about to refund on it, and a ledger read cannot improve on an explicit decline.
       */
      if (settlement.kind === "indeterminate") {
        const confirmed = await this.confirmFundingFromLedger(cardId, settlement);
        if (confirmed) {
          return {
            card: await this.getVirtualCard(cardId),
            providerTransactionId: settlement.providerTransactionId,
            providerReference: settlement.providerReference,
            /*
             * The status the LEDGER gave, not the `PROCESSING` from the fund call. This value
             * reaches `card_transactions` and the audit trail, and recording `PROCESSING` next
             * to a credited balance would misdescribe the evidence the credit rests on.
             */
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

  /**
   * Attempts made to find a PROCESSING funding in the card ledger, and the wait before each.
   *
   * Swerv's own verified note is that the balance moves "within seconds", so the budget is a few
   * seconds and no more: ~3.5s worst case, spent while the customer is still looking at a
   * spinner they expect. It is capped rather than generous on purpose — the fallback is not a
   * failure, it is the 202 that already worked, plus a reconciler that will settle the row
   * within two minutes. Trading a long request for a slightly earlier answer would be the wrong
   * way round, and a slow provider must not be able to hold a money request open.
   *
   * The first attempt waits before reading. A read issued in the same instant as the fund call
   * would essentially always miss, and would burn one of three chances to learn anything.
   */
  /*
   * Public and mutable so tests can zero it. Not `readonly`, and not hidden behind a
   * `NODE_ENV === "test"` branch: production and tests must run the SAME code path, and the only
   * thing a test needs to change is how long it waits. A `NODE_ENV` check would mean the confirm
   * loop that runs in production is not the loop any test has ever executed.
   */
  static FUND_CONFIRM_DELAYS_MS: readonly number[] = [600, 1100, 1800];

  /**
   * Ask the card's ledger whether an indeterminate funding has landed.
   *
   * Returns the confirmed provider status, or `null` for "could not prove it" — which covers a
   * genuine not-yet, a refusal (see rule 2 in `fundSettlement.ts`: a refusal found here is NOT
   * escalated to a definite failure) and every kind of failure to ask.
   *
   * Reads the RAW ledger rather than going through `getCardTransactions`, because
   * `toCardTransactionDTO` projects the provider's `reference` away for most consumers and this
   * match needs both `id` and `reference` — the fund response mints one of each and the ledger
   * may key the row by either.
   */
  private async confirmFundingFromLedger(
    cardId: string,
    settlement: Extract<FundSettlement, { kind: "indeterminate" }>,
  ): Promise<string | null> {
    const providerTransactionId = settlement.providerTransactionId;
    /*
     * No exact transaction id, no attempt. A provider reference is evidence for an operator but
     * is not identity: Swerv may reuse it, so it cannot authorize card-balance creation.
     */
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
        /*
         * Swallowed, and this is the one place in the funding path where swallowing is right.
         * We failed to ASK; that is not a statement about the money. Throwing would convert a
         * transient read failure into a funding error and lose the 202 — the outcome that
         * correctly says "unknown, kept, queued". Same reasoning as the reconciler's
         * `NETWORK_ERROR` verdict, which carries no financial authority.
         */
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

    /*
     * Logged, not raised. This is the normal path to a 202, which is already alarmed as
     * `card_funding_indeterminate` by the route with the reconciliation row id in it. A second
     * alarm here would double every genuine incident's noise.
     */
    console.log(
      `[Swerv] funding on ${cardId} not confirmed within the request window: ${lastReason}`,
    );
    return null;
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
  /**
   * Withdraw from a card, in the CARD's own currency. See `fundVirtualCard` on why the
   * currency is a parameter rather than the literal `"USD"` it used to be.
   *
   * PROVIDER VERIFIED 2026-09-09: `POST /cards/{id}/withdraw {"amount":100}` on a sandbox
   * NGN/Verve card holding 501 left it holding 401, with `total_funded` unchanged — so the
   * endpoint, the unit and the direction are the same for naira as for dollars.
   */
  async withdrawFromVirtualCard(
    cardId: string,
    amount: number,
    currency: string,
  ): Promise<CardWithdrawalReceipt> {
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
        { amount: toWireAmount(amount, currency) },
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
        /*
         * UNDECIDED, not refused — and the difference is the whole bug this replaced.
         *
         * This returned `false`, reasoned as "a freshly created customer is never card-eligible:
         * Swerv requires full KYC and this call has submitted tier-1 identity at most". True as a
         * statement about eligibility *right now*, and the wrong value for this field.
         *
         * `provider_customers.card_eligible` is nullable precisely so it can say three things, and
         * its own schema comment is explicit: "Null means not yet known". `false` means the provider
         * looked and said no. Writing `false` here collapsed "we have not asked yet" into "you were
         * refused" — and `cardEligibilityFor` reads `false` as `ISSUER_KYC_REJECTED`, whose message
         * is "Your card verification could not be completed. Please contact support."
         *
         * So every customer who reached the card screen between creation and full KYC was told
         * their verification had FAILED and to email support, when nothing had failed and nothing
         * was wrong with them. There is no way out of that message by doing anything correctly.
         *
         * "Not eligible yet" is already carried, twice, by `status: "PENDING"` and by
         * `syncedKycTier < FULL_KYC_TIER` — both of which the pending branch reads. This field adds
         * nothing by guessing.
         */
        cardEligible: undefined,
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
   * ── THE TIER VALUE, MEASURED RATHER THAN MAPPED ──────────────────────────────
   *
   * This used to send `tier: profile.tier >= 2 ? "2" : "1"`, reasoning that Swerv's
   * documented KYC input has two tiers and PulsePay's tiers map onto them. Every call
   * was rejected:
   *
   *     POST /customers/{id}/kyc  {"tier":"2"}  →  400 {"message":"Invalid kyc tier: 2."}
   *
   * `enum.KycTier` accepts neither `"1"` nor `"2"`, nor the numbers 1 or 2, nor
   * `TIER_1`, `TIER_2`, `LEVEL_1`, `BASIC`, `STANDARD`, `PREMIUM`, `LITE`, `PARTIAL`
   * or a dozen other candidates — all probed against the live sandbox with production
   * credentials. The one value it accepts is the literal string `"FULL"`, uppercase and
   * case-sensitive.
   *
   * So there is no tier MAPPING to make. Swerv's KYC input has one accepted value, and
   * the tier that comes back on the customer afterwards is reported in a different
   * vocabulary again (`tier: "TWO"`), which is why reading it as an input value led
   * nowhere. That asymmetry is the whole reason this was wrong.
   *
   * Because the input has a single value, PulsePay's tier is used only to decide
   * WHETHER to submit — the caller already gates on an approved tier — and not what to
   * put in this field.
   *
   * ── EVERY `information` FIELD IS REQUIRED ────────────────────────────────────
   *
   * `postal_code`, `state`, `city` and `address` were all sent conditionally, on the
   * reasonable principle that `VerifiedKycProfile` omits what PulsePay cannot assert.
   * Swerv's validator requires them:
   *
   *     {"message":"Key: 'CustomerKycInput.Tier1.PostalCode' Error:Field validation
   *                 for 'PostalCode' failed on the 'required' tag"}
   *
   * — it reports them one at a time, so each was found by iterating on their own
   * errors until the call returned `{"message":"Customer kyc submitted successfully"}`
   * and the customer read back `status: "APPROVED"`.
   *
   * A required field we cannot assert is therefore a reason to REFUSE the submission
   * here, not to send an empty string. An empty `state` would either be rejected
   * anyway or, worse, accepted — recording a blank address against a customer's
   * identity check at the provider.
   *
   * ── `bvn`, NOT `identity_number` ─────────────────────────────────────────────
   *
   * Worth stating because it looks like the field that should have changed. Their
   * error message says "Invalid bvn" even when the value is sent as
   * `identity_number`, which suggests a rename — but `identity_number` is NOT read:
   * sending it alone fails, and sending `bvn` succeeds. The existing field name was
   * already right and is deliberately unchanged.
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
      /*
       * Assembled first and checked as a set, because Swerv requires all of it and reports only
       * the first missing field. Sending a partial block costs a round trip to be told about one
       * field, then another, then another — and worse, it is indistinguishable from our own bug.
       */
      const missing: string[] = [];
      if (!profile.bvn) missing.push("bvn");
      if (!profile.dateOfBirth) missing.push("dateOfBirth");
      if (!profile.phone) missing.push("phone");
      if (!profile.address?.street) missing.push("address.street");
      if (!profile.address?.city) missing.push("address.city");
      if (!profile.address?.state) missing.push("address.state");
      if (!profile.address?.postalCode) missing.push("address.postalCode");
      /*
       * The identity DOCUMENT — required only from tier 2 up.
       *
       * Measured, because the requirement is invisible from the outside: submitting `tier: "FULL"`
       * with no document to a customer created by a bare `POST /customers` is ACCEPTED, and the
       * identical body to a customer who already has tier-1 KYC is rejected with
       * `Key: 'CustomerKycInput.Tier2.Document' Error:Field validation for 'Document' failed on the
       * 'required' tag`. The two differ only in the customer's prior state, which is why the same
       * payload passed in a probe and failed for every real customer.
       *
       * ## Why this is gated on the tier rather than always demanded
       *
       * Requiring it unconditionally was wrong, and it broke the tier-1 sync within minutes of
       * shipping: `buildVerifiedProfile` attaches the document only at tier 2 and above — by design,
       * because tier 1 is BVN-only and PulsePay has not verified an ID document at that point. So an
       * unconditional check refused a tier-1 submission for lacking something that legitimately does
       * not exist yet, replacing a provider error with one of our own.
       *
       * Tier 1 carries no document and Swerv does not ask for one there. From tier 2 the document is
       * both held and required, so that is where it is demanded.
       */
      if (profile.tier >= 2) {
        if (!profile.documentType) missing.push("documentType");
        if (!profile.documentNumber) missing.push("documentNumber");
      }

      if (missing.length) {
        /*
         * Refused rather than sent with blanks.
         *
         * Every one of these is required by Swerv's validator, and `VerifiedKycProfile`'s contract
         * is that an absent field is one PulsePay could not verify. Substituting an empty string
         * would either be rejected anyway or — the worse outcome — accepted, recording a blank
         * address against a customer's identity check at the provider and making our record and
         * theirs disagree about what was checked.
         *
         * A ValidationError is terminal for the sync row rather than retried, which is correct:
         * no number of retries will make PulsePay have verified a postcode it does not hold.
         */
        throw new ValidationError(
          PROVIDER,
          `submitCustomerKyc: Swerv requires every identity and address field, and PulsePay has ` +
            `not verified ${missing.join(", ")} for this customer. Refusing to send blanks — a ` +
            `blank accepted by the provider would record an identity check against data nobody ` +
            `verified. Collect the missing detail (postal code is part of the Tier 3 address ` +
            `review) and the sync will pick this customer up on its next pass.`,
        );
      }

      const information: Record<string, unknown> = {
        country: profile.country ?? "NG",
        // `bvn` is the field Swerv reads. `identity_number` is NOT — see the note above.
        bvn: profile.bvn,
        date_of_birth: profile.dateOfBirth,
        phone_number: profile.phone,
        address: profile.address!.street,
        city: profile.address!.city,
        state: profile.address!.state,
        postal_code: profile.address!.postalCode,
        /*
         * `{ type, number }` nested under `document`, and not one of the flatter spellings.
         *
         * Established by walking the plausible shapes against the live sandbox on 2026-09-07. This
         * one returned `{"message":"Customer kyc submitted successfully"}` and moved the customer to
         * `status: APPROVED, tier: TWO`. The alternatives were not needed once this passed, but the
         * shapes tried and rejected before it are worth naming so nobody re-derives them:
         * `document` as a bare string, `document_type` + `document_number`, a top-level `document`
         * beside `information`, a `tier2: { document }` block, and `identity_type` +
         * `identity_number`.
         *
         * `type` is PulsePay's provider-neutral name for the ID — NIN, DRIVERS_LICENSE, VOTERS_CARD,
         * PASSPORT — mapped from 9PSB's numeric code in `kycSync.mapIdType`.
         */
        // Omitted entirely at tier 1, where there is no verified document to describe. An empty
        // `document` object is not the same claim as no document, and Swerv accepts tier 1 without.
        ...(profile.documentType && profile.documentNumber
          ? { document: { type: profile.documentType, number: profile.documentNumber } }
          : {}),
      };

      const body: Record<string, unknown> = {
        /*
         * The ONE value `enum.KycTier` accepts. Not derived from `profile.tier`: every numeric and
         * TIER_n form is rejected outright. Probed against the live sandbox — see the note above.
         */
        tier: SWERV_KYC_TIER,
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

  /**
   * Declared so the product can stop OFFERING this, rather than offering it and failing.
   *
   * The methods below throw by design, and that was surfacing to customers as "Something went wrong
   * on our side. Please try again" on their own Connected Subscriptions screen — a retry prompt for
   * an API that does not exist. `merchantTokensSupported` reads this and the row is hidden.
   */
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
   * resolves. This is deliberate: the previous issuer's diagnostics reported `authOk: true`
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
  private resolveCardProduct(
    currency: string,
    /**
     * The scheme the customer chose, if they were offered a choice.
     *
     * Takes precedence over the configured default, because the customer is the right owner of this
     * decision and is paying for the result. It is still validated against `SUPPORTED_COMBINATIONS`
     * below — a request for a scheme Swerv does not issue in this currency is refused, never
     * quietly downgraded to the configured one. Issuing a network somebody did not pick, after
     * taking their money for the one they did, is the failure this ordering prevents.
     */
    requested?: string,
  ): { issuer: SwervCardIssuer; type: SwervCardType } {
    if (currency === "NGN") {
      // Only one legal NGN combination exists, so there is nothing to choose.
      return { issuer: "VERVE", type: "DEFAULT" };
    }

    const asked = (requested ?? "").trim().toUpperCase();
    /*
     * An unrecognised value is REFUSED rather than ignored. Falling back to the default would take
     * payment and hand over a card the customer did not ask for — and a typo in a client build would
     * do it silently, across every customer, with nothing in the logs to say so.
     */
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

    /*
     * ── The type is DERIVED when the issuer leaves no choice ──────────────────
     *
     * `usdCardType` returns null when unset, and this table is the authority on what is legal. USD
     * Mastercard supports LITE and nothing else, so there is nothing for an operator to decide —
     * and making them decide it was a trap: setting `SWERV_USD_CARD_ISSUER=MASTERCARD` alone left
     * the type at its old `DEFAULT` and this function then refused the pairing it had just been
     * asked for. Switching to the brand PulsePay actually sells broke card issuance.
     *
     * An explicit setting is still honoured and still validated below, so VISA's three types remain
     * a real choice. Only the case with one legal answer is filled in.
     */
    const configured = paymentConfig.swerv.usdCardType as SwervCardType | null;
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
      const res = await swervClient.request<SwervSuccessResponse>(
        "POST",
        `/cards/${encodeURIComponent(cardId)}/${operation}`,
      );
      /*
       * Swerv answers with `{ message }` only — no status. And the message matters: a freeze comes
       * back "Card frozen is processing", which is an acknowledgement, not a confirmation.
       *
       * Measured against the live provider, more than a minute after that call, the card still read
       * `{ "freeze": false, "status": "ACTIVE" }`. PulsePay was recording `frozen` with
       * `syncStatus: CONFIRMED` on the strength of the word "processing", so a customer who froze a
       * card they believed compromised was shown a frozen card the issuer would still authorise.
       *
       * `confirmed: false` hands that distinction to the lifecycle layer, which already models it:
       * the card stays in an unusable `*_pending` status until the reconciler or the `card.freezed`
       * webhook reads the provider's own state. The status reported here is still the INTENDED one,
       * because that is what the operation asked for.
       */
      const accepted = describesAcceptedNotConfirmed(res?.message);
      if (accepted) {
        console.log(
          `[Swerv] ${operation} on ${cardId} was ACCEPTED, not confirmed ("${res?.message}") — ` +
            `leaving it pending for the reconciler`,
        );
      }
      return { cardId, status: intendedStatusAfter(operation), confirmed: !accepted };
    } catch (err) {
      /*
       * "That is already the case" is not a failure.
       *
       * Swerv refuses `POST /cards/{id}/unfreeze` on a card that is not frozen, with a 400 reading
       * "card is already unfrozen". PulsePay read that as the unfreeze having failed, left the row
       * in `unfreeze_pending` — which `cardStateOf` reports as FROZEN BY YOU — and retried on a
       * backoff that grew into hours. A customer's ACTIVE card was displayed as frozen, with both
       * controls hidden, by the very error that said it was not frozen.
       *
       * These calls ask for a STATE, not for an event. If the provider says the card is already in
       * it, the intent is satisfied and there is nothing to retry. See
       * `describesAlreadyInTargetState` for why the phrase must agree with the operation.
       */
      const message = err instanceof Error ? err.message : String(err);
      if (describesAlreadyInTargetState(operation, message)) {
        console.log(
          `[Swerv] ${operation} on ${cardId}: provider reports it is already ` +
            `${intendedStatusAfter(operation)} — treating as settled`,
        );
        // `confirmed: true`, unlike the accepted-not-applied case above: the provider is not
        // promising to act, it is stating that the card is already in this state.
        return { cardId, status: intendedStatusAfter(operation), confirmed: true };
      }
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
    const billingAddress = readBillingAddress(raw);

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
      // The issuer's US address for this card — what a merchant's AVS check
      // verifies. Omitted when Swerv supplies no usable one.
      ...(billingAddress ? { billingAddress } : {}),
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
      /*
       * Carried through verbatim rather than mapped.
       *
       * `type` above already folds this into DEBIT/CREDIT, which is what made a withdrawal and a
       * purchase indistinguishable to anything reading this ledger. The reconciler needs to know
       * WHICH, and it asks `isSwervWithdrawalCategory` — the same predicate the webhook path uses —
       * so the raw provider value is what belongs here. Normalising it to a PulsePay vocabulary would
       * put a second interpretation of the same field in a second place.
       */
      category: nonEmpty(t.category) ?? null,
      /*
       * Carried through so a correlation can match on either key. Note `id` above already falls
       * back to `reference` when the row has no id — this is NOT that. This is the reference in
       * its own right, so a caller comparing against a funding's `transaction.reference` finds it
       * even on a row that DOES have an id. `nonEmpty` rather than the raw value, so an empty
       * string never becomes an identifier that could match another empty one.
       */
      reference: nonEmpty(t.reference) ?? null,
      /*
       * The transaction id ALONE, with no reference fallback — unlike `id` above, which keeps its
       * long-standing `t.id ?? t.reference` behaviour for display and for callers that predate this
       * field. `exactProviderTransactionId` rather than `nonEmpty` because Swerv may send the id as
       * a JSON number, and a number that is dropped here reads downstream as "this funding is not
       * in the issuer's history" — the verdict that starts a refund. See
       * payment/providerTransactionId.ts.
       */
      providerTransactionId: exactProviderTransactionId(t.id),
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

    const providerTier = parseSwervTier(raw.tier);
    if (providerTier === undefined) return undefined;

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
