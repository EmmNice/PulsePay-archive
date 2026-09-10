/**
 * PulsePay Card Provider Adapter
 *
 * Backward-compatible shim that delegates to the payment abstraction layer while
 * keeping the same exported function signatures that routes.ts depends on.
 *
 * FX calculation logic remains here because it is business logic, not provider
 * logic — the adapter layer only receives a pre-calculated USD amount.
 */

import { PaymentProviderFactory } from "./payment/PaymentProviderFactory";
import { paymentConfig } from "./payment/config/PaymentConfig";
import type { ProviderName } from "./payment/types/IPaymentProvider";
import { cardProviderNameFor } from "./cards/provider-routing";
import type {
  CardBillingAddress,
  CardFundingReceipt,
  MerchantTokenDTO,
} from "./payment/types/dtos";

/*
 * Whether card requests reach the issuer is decided by paymentConfig, not here.
 *
 * This module used to compute its own answer: MOCK_MODE (no key) and
 * EFFECTIVE_MOCK (no key OR not a live_ key), with a startup warning that a test
 * key means "cards will be mocked locally". That model was deliberately retired
 * in PaymentConfig — fabrication now requires an explicit ALLOW_MOCK_CARDS=true,
 * precisely so a sandbox key could not silently turn the card product into
 * invented PANs — but these constants were left behind, unused by any routing
 * decision and contradicting the adapter they front. Anything reading them, or
 * the warning they printed, was told cards were mocked while the adapter was
 * calling the provider for real.
 *
 * Exported here so callers that need the same answer as the adapter ask one
 * question instead of guessing from a key prefix.
 *
 * It reads `paymentConfig.cards`, not a vendor's config block. It used to be
 * one issuer's config block — a platform-wide fabrication switch
 * parked inside one issuer's settings, which would have been deleted along with that
 * issuer and taken the only report of fabrication with it.
 */
export const CARDS_ARE_FABRICATED = paymentConfig.cards.mockCardsAllowed;

// Re-export the MerchantToken type for consumers that import it from here
export type { MerchantTokenDTO as MerchantToken };

export interface CardProviderResult {
  cardId: string;
  maskedNumber: string;
  fullCardNumber?: string; // full PAN — only present for mock cards
  cvv?: string;            // 3-digit CVV — only present for mock cards
  expiryMonth: string;
  expiryYear: string;
  cardType: string;
  currency: string;
  balance: number;
  status: "active" | "frozen" | "terminated" | "pending";
  nameOnCard: string;
  providerRef?: string;
  isMock?: boolean;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Resolve the issuer for a card.
 *
 * ## Prefer the card's recorded issuer; fall back to currency routing
 *
 * `issuedBy` is `virtual_cards.provider` — the issuer that actually created this
 * card, written at issuance and never changed. When it is present it WINS, and
 * that is the whole point of the column.
 *
 * Currency routing alone was correct only while each currency had one issuer for
 * all time, and it does not. Under pure currency routing, flipping
 * `PROVIDER_CARD_ISSUING_USD` would retroactively re-address every USD card ever
 * issued — so freezing a card held at the previous issuer would send that issuer's
 * card id to the new one, take a 404, and mark the card FAILED while it remained
 * perfectly spendable. A customer pressing "freeze" on a card they believe is
 * compromised, and being told it worked, is the exact failure `cards/status.ts`
 * exists to prevent.
 *
 * The fallback covers rows written before the column existed. It is the old
 * behaviour, unchanged, so nothing regresses — but a card issued from now on never
 * relies on it.
 */
function getCardProvider(currency: "USD" | "NGN", issuedBy?: string | null) {
  if (issuedBy) {
    const name = issuedBy.trim().toLowerCase();
    /*
     * Checked against the REGISTERED providers, not the known names.
     *
     * `KNOWN_PROVIDER_NAMES` is documented in ProviderCapabilities as "for tests and
     * diagnostics — not for business logic", and it includes `mock`, which the
     * factory does not register. Validating against it would let a row recording
     * `provider = 'mock'` pass the check and then throw out of `getProvider` with a
     * registry error instead of the explanation below.
     */
    if (PaymentProviderFactory.listProviders().includes(name as ProviderName)) {
      return PaymentProviderFactory.getProvider(name as ProviderName);
    }
    /*
     * REFUSED, not re-addressed.
     *
     * This used to `console.warn` and fall through to currency routing, which is the
     * single most dangerous line this module could contain: a card recording an issuer
     * PulsePay can no longer resolve would have its id sent to a DIFFERENT issuer.
     * The best case is a 404 that marks a healthy card FAILED. The worst case is the
     * id colliding with something real at the other issuer.
     *
     * A stored provider name is a fact about where the card lives. If we cannot honour
     * it, the honest answer is "this card cannot be managed from here" — which the
     * caller reports as a failed card operation — not "we tried somewhere else".
     *
     * Nothing can write an unregistered name today; the column is populated from
     * `ProviderName`. This is the net under a retired adapter, a hand-edited row, or a
     * rollback to a build that does not know the name.
     */
    throw new Error(
      `This card is held at "${issuedBy}", which is no longer a provider PulsePay can reach, ` +
        `so it cannot be managed automatically. It has NOT been re-addressed to another ` +
        `issuer. Escalate to support with the card reference.`,
    );
  }
  return PaymentProviderFactory.getProvider(cardProviderNameFor(currency));
}

// ── Card Management ───────────────────────────────────────────────────────────

export async function createCard(params: {
  userId: string;
  currency: "USD" | "NGN";
  nameOnCard: string;
  fundingAmountUsd?: number;
  /** The scheme the customer chose. Passed through untouched; the issuer validates it. */
  network?: string;
}): Promise<CardProviderResult> {
  const card = await getCardProvider(params.currency).createVirtualCard(params);
  return {
    cardId: card.cardId,
    maskedNumber: card.maskedNumber,
    fullCardNumber: card.fullCardNumber,
    cvv: card.cvv,
    expiryMonth: card.expiryMonth,
    expiryYear: card.expiryYear,
    cardType: card.cardType,
    currency: card.currency,
    balance: card.balance,
    status: card.status === "pending" ? "pending" : card.status,
    nameOnCard: card.nameOnCard,
    providerRef: card.providerRef,
    isMock: card.isMock,
  };
}

/*
 * `issuedBy` on each of the functions below is `virtual_cards.provider`.
 *
 * Optional so every existing call site keeps compiling and keeps its old
 * behaviour, but callers that hold the card row SHOULD pass it — see
 * `getCardProvider` for what currency-only resolution costs once a currency
 * changes issuer.
 */
export async function freezeCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<{ status: string; confirmed?: boolean }> {
  const result = await getCardProvider(currency, issuedBy).freezeVirtualCard(cardId);
  /*
   * `confirmed` is carried through, not dropped.
   *
   * This returned `{ status }` alone, which threw away the distinction between "the issuer has
   * frozen this card" and "the issuer has accepted a freeze it has not applied". Swerv answers the
   * second — "Card frozen is processing" — and the card was still `freeze: false` at the provider a
   * minute later, while PulsePay had recorded a CONFIRMED freeze and told the customer so.
   */
  return { status: result.status, confirmed: result.confirmed };
}

export async function unfreezeCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<{ status: string; confirmed?: boolean }> {
  const result = await getCardProvider(currency, issuedBy).unfreezeVirtualCard(cardId);
  return { status: result.status, confirmed: result.confirmed };
}

/**
 * Fetch the card from the issuer.
 *
 * Used by /reveal to obtain the CVV at request time, because the CVV is not
 * stored anywhere (PCI DSS). Goes through the adapter so mock cards short-circuit
 * instead of hitting the provider. Returns null when the issuer has nothing to
 * say — callers must degrade rather than fabricate.
 */
export async function getCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<IssuerCardRead | null> {
  try {
    const card = await getCardProvider(currency, issuedBy).getVirtualCard(cardId);
    if (!card) return null;
    /*
     * Returned field by field, not cast.
     *
     * This used to `return card as { cvv?, status? }`, which narrowed the TYPE while
     * returning the whole `VirtualCardDTO` — and for an issuer that decrypts card
     * details on read, that object contains a full PAN. The signature said a PAN was
     * impossible, so the first caller to log or serialise the whole result would have
     * logged one while believing it could not. Constructing the result explicitly
     * makes the declared type true at runtime.
     */
    return {
      status: card.status,
      cvv: card.cvv,
      fullCardNumber: card.fullCardNumber,
      maskedNumber: card.maskedNumber,
      expiryMonth: card.expiryMonth,
      expiryYear: card.expiryYear,
      balance: card.balance,
      cardType: card.cardType,
      billingAddress: card.billingAddress,
    };
  } catch {
    return null;
  }
}

/**
 * What a caller may read back from the issuer for one card.
 *
 * `cvv` and `fullCardNumber` are DELIBERATELY part of this type: `/reveal` needs the
 * CVV (never stored, PCI DSS) and the async-issuance backfill needs the PAN. Because
 * they are declared, a reviewer can see that anything logging this object whole logs
 * card credentials — which is the property the previous cast concealed.
 */
export interface IssuerCardRead {
  status?: string;
  cvv?: string;
  fullCardNumber?: string;
  maskedNumber?: string;
  expiryMonth?: string;
  expiryYear?: string;
  balance?: number;
  cardType?: string;
  /**
   * The issuer's billing address for this card — NOT the cardholder's address.
   * Merchants AVS-check the checkout form against this, so the customer needs it
   * to complete a foreign payment. Not a credential, but issuer-owned and read
   * live for the same reason the CVV is: it is not stored anywhere.
   */
  billingAddress?: CardBillingAddress;
}

export async function terminateCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<void> {
  await getCardProvider(currency, issuedBy).terminateVirtualCard(cardId);
}

/**
 * Credit an already-converted USD amount to the card at the issuer.
 *
 * This used to be `fundCardUsd`, which did three things: computed the FX
 * conversion, called the issuer, and returned the margin. That coupling caused
 * the bug it is being split to fix — because the conversion and the provider call
 * were one await, there was no point between them at which the caller could take
 * the customer's naira, so the issuer was funded before the wallet was debited.
 *
 * The arithmetic now lives in `cards/fx.ts` (the single rate authority) and this
 * function does exactly one thing: tell the issuer. The caller decides the order,
 * which is the only place that decision can safely be made.
 */
export async function fundCardUsdAtIssuer(params: {
  cardId: string;
  amountUsd: number;
  /** `virtual_cards.provider` — the issuer that holds this card. */
  issuedBy?: string | null;
}): Promise<CardFundingReceipt> {
  /*
   * USD *is* currency-routed, and the issuer for this card is whoever created it.
   *
   * This used to call `getCardProvider("USD")` with a comment asserting that
   * "one issuer serves every USD card regardless" — true when there was only one
   * USD issuer, false now that `PROVIDER_CARD_ISSUING_USD` exists. Left as it was,
   * flipping that variable would send an existing card's id to a different issuer
   * and fund nothing, while the wallet debit was refunded and the failure recorded
   * against the wrong vendor.
   */
  /*
   * The receipt is RETURNED now, not discarded.
   *
   * This function was `Promise<void>` and threw the provider's answer away. Swerv have since
   * confirmed that `POST /cards/{id}/fund` answers `COMPLETED` synchronously and carries a
   * `transaction.id` — so the answer is both the settlement decision and the key that stops the
   * `FUNDING` webhook crediting the same funding twice. Discarding it meant a 200 whose body
   * said `FAILED` was indistinguishable from a success.
   *
   * The adapter throws when the response is not settled, so reaching the return statement here
   * means the issuer confirmed it. The caller still decides the ORDER — see the route.
   */
  return await getCardProvider("USD", params.issuedBy).fundVirtualCard(
    params.cardId,
    params.amountUsd,
    "USD",
  );
}

/**
 * Fund a card at its issuer, in the card's own currency.
 *
 * ## Why this replaces `fundCardNgn`
 *
 * `fundCardNgn` made no provider call at all — it returned the amount it was given:
 *
 *     export async function fundCardNgn(params) { return { amountNgn: params.amountNgn }; }
 *
 * So a naira card's balance was local arithmetic no issuer stood behind. A customer funded one
 * three times, the issuer was never told, and ₦2,998 existed only in PulsePay's records. See
 * docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
 *
 * The reason given for the local path was that no provider documented a naira card funding
 * call. That was checked and is not true of the issuer actually holding these cards:
 *
 * PROVIDER VERIFIED 2026-09-09, fresh sandbox NGN/Verve card `card_nNSy5DDHL4m3NpCkHAci`:
 *
 *     POST /cards/{id}/fund {"amount":500}   → 200 PROCESSING, then balance 1 → 501
 *     POST /cards/{id}/withdraw {"amount":100} → 200 PROCESSING, then balance 501 → 401
 *     GET  /cards/{id}                        → currency "NGN", issuer "Verve"
 *
 * Same endpoint, same shape, same MAJOR unit as USD.
 *
 * ## One function for both currencies
 *
 * Deliberately not a second naira-shaped function beside the dollar one. Two functions is how
 * the currencies drifted in the first place: the USD path grew settlement classification, an
 * indeterminate branch and a reconciler, and the NGN path grew none of it because it was not
 * the same code. The currency is a parameter; everything else is shared.
 */
export async function fundCardAtIssuer(params: {
  cardId: string;
  /** Amount in the CARD's currency — dollars for a USD card, naira for an NGN card. */
  amount: number;
  currency: "USD" | "NGN";
  /** `virtual_cards.provider` — the issuer that holds this card. */
  issuedBy?: string | null;
}): Promise<CardFundingReceipt> {
  return await getCardProvider(params.currency, params.issuedBy).fundVirtualCard(
    params.cardId,
    params.amount,
    params.currency,
  );
}

/**
 * Fund a NGN card directly (no FX conversion, 1:1 NGN).
 *
 * NGN cards are always stored locally — no provider API call needed today.
 * This predates the 9PSB routing split and is unchanged by it: nothing in
 * 9PSB's available documentation describes a "fund a card" call, so this
 * function does not speculatively invent one. If 9PSB's card-issuance API
 * turns out to require an explicit funding call once their docs arrive, this
 * is the one place to add it — see docs/9psb-card-issuance-open-questions.md.
 */
/*
 * `fundCardNgn` was REMOVED, and this note is deliberately left where it stood.
 *
 * It returned `{ amountNgn: params.amountNgn }` and called no provider, which is how a naira
 * card's balance became a number with nothing behind it. Anyone reaching for it should use
 * `fundCardAtIssuer({ currency: "NGN" })` above — one funding path, both currencies, with the
 * settlement classification and the reconciliation the naira path never had.
 *
 * Three tests assert it does not come back: `__tests__/card-currency-separation.test.ts`,
 * `__tests__/ngn-card-containment.test.ts` and `cards/__tests__/fx.test.ts`.
 */

/**
 * Tell the issuer to release funds from the card. No FX, no arithmetic.
 *
 * This used to compute `amount × fxBaseRate` itself and return the naira figure, which
 * put a second FX calculation in the provider shim — a place with no access to the
 * configured conversion fee and no reason to know about naira at all. `cards/fx.ts` is
 * the single rate authority, so the caller quotes there and this function does exactly
 * one thing: instruct the issuer.
 *
 * BOTH currencies reach the issuer. The previous version of this note said "NGN cards make
 * no provider call, unchanged: nothing in either issuer's documented API describes releasing
 * funds from an NGN card" — that claim was never checked against the issuer actually holding
 * these cards, and it is false. It is left quoted here because it is the sentence that made a
 * fabricated settlement look deliberate for three weeks.
 */
export async function withdrawFromCard(params: {
  cardId: string;
  currency: string;
  amount: number;
  /** `virtual_cards.provider` — the issuer that holds this card. */
  issuedBy?: string | null;
}): Promise<CardWithdrawalOutcome> {
  /*
   * Both currencies reach the issuer now.
   *
   * This used to return `CONFIRMED` for any non-USD card without calling anyone — "the movement
   * is settled by definition the moment PulsePay's own ledger records it". That is what let a
   * card whose issuer held ₦1 pay ₦2,002 back into a wallet: self-consistent inside PulsePay,
   * and unrelated to anything the issuer knew.
   *
   * PROVIDER VERIFIED 2026-09-09: `POST /cards/{id}/withdraw` works on an NGN/Verve card and
   * moves the issuer's balance. So there is no reason to fabricate a settlement, and every
   * reason not to.
   */
  const currency = params.currency === "NGN" ? "NGN" : "USD";
  const provider = getCardProvider(currency, params.issuedBy);
  const receipt = await provider.withdrawFromVirtualCard(params.cardId, params.amount, currency);

  /*
   * The provider declares when its withdrawals settle; this shim does not guess.
   *
   * An adapter that says nothing means `SYNCHRONOUS`, which is the historical behaviour
   * and true of an issuer whose API returns the updated card, so a 200 genuinely does
   * mean the funds moved. Swerv declares `CONFIRMED_BY_WEBHOOK` because its response
   * cannot carry that meaning.
   */
  return {
    settlement:
      provider.withdrawalSettlement === "CONFIRMED_BY_WEBHOOK" ? "PENDING_CONFIRMATION" : "CONFIRMED",
    /*
     * Carried through from the issuer, replacing the hard-coded `null` that used to be here.
     *
     * That null was load-bearing on a belief that turned out to be wrong: the Swerv adapter
     * documented its withdraw response as `{ message }` with "no reference, no status, no
     * amount", so there was genuinely nothing to pass along. Swerv confirmed on 2026-08-31
     * that the response DOES carry `transaction.id` and `transaction.reference`, and that
     * the settling `card.transaction` webhook's `transaction_id` matches the former — which
     * turns settlement matching from an inference into a lookup.
     */
    providerTransactionId: receipt.providerTransactionId,
    providerRef: receipt.providerReference,
  };
}

/**
 * Push a card PIN to the issuer that holds the card, when that issuer holds one.
 *
 * Returns which of three things happened, because the customer must be told the truth and
 * the three answers are different:
 *
 *   · `SET` — the issuer accepted it. The PIN works at a terminal.
 *   · `NOT_SUPPORTED` — this issuer has no PIN for this product. PulsePay's own card PIN
 *     still applies to PulsePay's own checks, but no terminal will validate it. Saying
 *     "PIN set" without qualification here would be a lie the customer only discovers at
 *     an ATM.
 *   · it throws — the issuer was reachable and refused, or unreachable. The caller must
 *     NOT record a PIN as set, because it is not.
 *
 * The capability is declared by the adapter rather than discovered by attempting the call,
 * since a failed attempt cannot tell "no PIN on this product" apart from "briefly
 * unreachable".
 */
export async function setCardPin(params: {
  cardId: string;
  currency: string;
  pin: string;
  issuedBy?: string | null;
}): Promise<"SET" | "NOT_SUPPORTED"> {
  if (!cardPinSupported({ currency: params.currency, issuedBy: params.issuedBy })) {
    return "NOT_SUPPORTED";
  }
  const provider = getCardProvider(params.currency === "USD" ? "USD" : "NGN", params.issuedBy);
  // Non-null by construction: `cardPinSupported` returns false when the method is absent.
  await provider.setCardPin!(params.cardId, params.pin);
  return "SET";
}

/**
 * Does the issuer of this card hold a PIN for it?
 *
 * ## Why this is separate from `setCardPin`, and synchronous
 *
 * `setCardPin` could only answer the question as a side effect of trying — so the only way a
 * client learned "this card type has no issuer PIN" was to walk a customer all the way
 * through choosing and confirming a PIN and then read `issuerPin: "NOT_SUPPORTED"` off the
 * success response.
 *
 * That produced a genuinely bad flow for USD cardholders. Swerv have now confirmed
 * explicitly that there is **no PIN-management API for USD Visa or Mastercard virtual
 * cards** — the documented Set Card PIN endpoint is NGN Verve only, and those USD cards "are
 * intended for online/card-not-present transactions and are not expected to require a card
 * PIN". So the answer is knowable in advance, always, for every card. It should be told to
 * the customer before they start, not after they finish.
 *
 * No network call: it reads the adapter's declared `cardPinCurrencies`. That is what makes it
 * safe to call while serialising a list of cards, which is where it is needed.
 *
 * ## Why both functions go through this
 *
 * So there is one rule. If the capability check and the setter could disagree, a client would
 * be told a PIN is supported and then be refused — the exact inconsistency this exists to
 * remove.
 */
export function cardPinSupported(params: {
  currency: string | null | undefined;
  /** `virtual_cards.provider` — the issuer that holds this card. */
  issuedBy?: string | null;
}): boolean {
  const currency = (params.currency ?? "NGN").toUpperCase();
  try {
    const provider = getCardProvider(currency === "USD" ? "USD" : "NGN", params.issuedBy);
    const supported = provider.cardPinCurrencies;
    return !!provider.setCardPin && !!supported && supported.includes(currency);
  } catch {
    /*
     * No resolvable issuer — a mock card, or a provider that is no longer configured.
     * "We cannot promise a terminal will accept a PIN" is the honest answer, and it is the
     * one that under-promises rather than over-promises.
     */
    return false;
  }
}

/**
 * Can the issuer of this card tell us which merchants hold billing access to it?
 *
 * Same shape and the same reasoning as `cardPinSupported`: declared by the adapter, answered without
 * a network call so it can be attached to every card in a list, and false whenever the issuer cannot
 * be resolved.
 *
 * The row it controls is "Connected Subscriptions". Swerv has no merchant-token API, so on a Swerv
 * card that screen could only ever show an error — and it showed the generic "Something went wrong
 * on our side. Please try again", which invites a customer to retry forever and then contact support
 * about a feature that does not exist for their card. Better not to offer it.
 */
export function merchantTokensSupported(params: {
  currency: string | null | undefined;
  /** `virtual_cards.provider` — the issuer that holds this card. */
  issuedBy?: string | null;
}): boolean {
  const currency = (params.currency ?? "NGN").toUpperCase();
  try {
    return !!getCardProvider(currency === "USD" ? "USD" : "NGN", params.issuedBy)
      .supportsMerchantTokens;
  } catch {
    return false;
  }
}

/** What a withdrawal instruction actually achieved at the issuer. */
export interface CardWithdrawalOutcome {
  /**
   * `CONFIRMED` — the funds have moved and the customer may be credited now.
   * `PENDING_CONFIRMATION` — the instruction was accepted. Crediting the customer on
   * this would be crediting them for money that may not have moved.
   */
  settlement: "CONFIRMED" | "PENDING_CONFIRMATION";
  /**
   * The issuer's id for the transaction this instruction created — the correlation key.
   *
   * Swerv confirmed this is `transaction.id` from the withdraw response, and that the
   * settling `card.transaction` webhook carries the same value in `transaction_id`. Storing
   * it at authorisation time is what lets a settlement be matched to one specific
   * withdrawal instead of being inferred from card plus amount.
   *
   * Null when the issuer returned nothing usable. That is a supported outcome, not an
   * error: the settlement path falls back to the older match. It must never be filled with
   * a placeholder, because downstream a non-null value is treated as an exact identity.
   */
  providerTransactionId: string | null;
  /**
   * The issuer's secondary reference for the same transaction.
   *
   * Swerv described this as a reconciliation identifier rather than the correlation key, so
   * it is stored for reconciling against their records and is not used for matching.
   */
  providerRef: string | null;
}

export async function getCardTransactions(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<any[]> {
  return getCardProvider(currency, issuedBy).getCardTransactions(cardId);
}

// ── Merchant Token Management ─────────────────────────────────────────────────

export async function getMerchantTokens(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<MerchantTokenDTO[]> {
  return getCardProvider(currency, issuedBy).listMerchantTokens(cardId);
}

export async function revokeMerchantToken(
  cardId: string,
  tokenId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<{ success: boolean; merchantName: string }> {
  return getCardProvider(currency, issuedBy).revokeMerchantToken(cardId, tokenId);
}
