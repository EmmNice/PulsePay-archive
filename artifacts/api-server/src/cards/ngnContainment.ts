/**
 * Containment for NGN card money movement.
 *
 * ## Why this exists
 *
 * A naira card's balance was never held by its issuer. `card_provider_adapter.fundCardNgn`
 * made no provider call — it returned the amount it was given — and `withdrawFromCard`
 * returned `CONFIRMED` for any non-USD card without contacting anyone. So funding an NGN
 * card debited the customer's wallet and incremented a number in `virtual_cards.balance`
 * that no issuer stood behind.
 *
 * That is written in the past tense as of 2026-09-09: `fundCardNgn` is deleted,
 * `fundCardAtIssuer` calls `POST /cards/{id}/fund` for both currencies, and naira withdrawal
 * calls `POST /cards/{id}/withdraw`. This module is kept, and its default is still closed,
 * for the reason set out under "Why the default is still CLOSED" below — the code defect is
 * gone, but the deployed system has not yet been observed doing it correctly.
 *
 * PROVIDER VERIFIED, 2026-09-09: for card `card_nHfPo6M13UmSuaT7hR8f`, Swerv report
 * `balance: 1`, `total_funded: 1`, and exactly one transaction in the card's lifetime — the
 * ₦1 creation minimum. PulsePay's own card ledger for the same card derives ₦2,999. A
 * customer funded it, watched the displayed balance rise, froze the card, and the first
 * `card.updated` since the fundings replaced the local figure with the issuer's ₦1.
 * ₦2,998 of their money was in PulsePay's records and nowhere else.
 *
 * See docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
 *
 * ## What this module is, and what it is not
 *
 * It is a stop, not a fix. It refuses new NGN card money movement so the unbacked total
 * cannot grow while the architecture is decided. It does not touch a single existing
 * record: no balance is adjusted, no transaction is rewritten, no card is cancelled.
 * Cards stay visible, and freeze/unfreeze keeps working — those are control operations
 * that move no money, and a customer must not lose the ability to freeze a card because
 * PulsePay has a funding defect.
 *
 * ## Why the default is still CLOSED
 *
 * `ngn_card_money_movement_enabled` defaults to **false**. A containment flag that
 * defaults open is not containment: it protects only the deployments where somebody
 * remembered to close it. This follows the convention `referral_auto_payout` already sets
 * in controls.ts — "money must never move without an operator opting in".
 *
 * The original re-opening condition was "until NGN funding reaches the issuer". That
 * condition is now MET in code, and the gate is still closed, deliberately. The condition was
 * too weak: it could be satisfied by a diff, and a diff cannot show that the deployed
 * webhook, event inbox, reconciler and balance sync agree with each other on real provider
 * traffic. The naira path is verified in the provider's sandbox through this repository's own
 * adapter — funding ₦250 moved the provider balance 401 → 651, withdrawing ₦100 moved it
 * 651 → 551 — and that is a statement about the adapter, not about the deployed service.
 *
 * The condition for opening it is therefore: a single naira funding and a single naira
 * withdrawal traced end-to-end on the deployed system, from wallet debit through the
 * provider transaction, the webhook, the inbox row, the reconciliation verdict, the card
 * balance, the card ledger and the API response. Until that trace exists, flipping this flag
 * re-opens customer money movement on the strength of a test suite — which is the reasoning
 * that produced the incident in the first place.
 *
 * ## Why it is pure
 *
 * No import of `../db`: that module opens a connection pool at import time and throws
 * without `DATABASE_URL`, which would make this logic untestable. The caller reads the
 * control and passes the boolean in. Same reasoning as `cards/issuerLedgerMatch.ts`.
 */

/** The `bank_controls` key. One spelling, shared by every enforcement point. */
export const NGN_CARD_MOVEMENT_CONTROL = "ngn_card_money_movement_enabled" as const;

/**
 * The refusal, in one place, so both enforcement points answer identically.
 *
 * A deterministic code and a fixed sentence: the clients branch on `code`, and a refusal
 * whose wording differs between the funding screen and the withdrawal screen reads as two
 * different faults.
 *
 * The copy leads with what is true, states that nothing of theirs has been touched, and
 * invents no timeframe — PulsePay does not yet know when this reopens, and a promised date
 * that slips is worse than no date. It is 137 characters, inside the 180-character budget
 * both clients enforce in `toUserMessage` before substituting a generic fallback.
 */
export const NGN_CARD_MOVEMENT_REFUSAL = {
  code: "NGN_CARD_MOVEMENT_DISABLED",
  message:
    "Naira card top-ups and withdrawals are paused while we complete a review. " +
    "Your card and your wallet balance are not affected.",
} as const;

export type NgnCardMovementRefusal = typeof NGN_CARD_MOVEMENT_REFUSAL;

/**
 * Should this card movement be refused?
 *
 * Returns the refusal to send, or `null` to proceed.
 *
 * Currency-driven rather than route-driven, deliberately: `POST /api/cards/:cardId/fund`
 * and `POST /api/cards/:cardId/withdraw` each serve both currencies, and the currency is
 * only known once the card row has been read. A route-level middleware would therefore
 * have to block USD too, or block nothing — which is why this is a check inside the
 * handler rather than another `requireService` mount.
 *
 * @param currency the CARD's currency, read from `virtual_cards` — never a client-supplied
 *                 value. A caller passing the request body's currency would let a client
 *                 relabel a naira card as USD and walk through the gate.
 * @param enabled  the operator control. Absent or unparseable resolves to the declared
 *                 default, which is `false`.
 */
export function ngnCardMovementRefusal(args: {
  currency: string | null | undefined;
  enabled: boolean;
}): NgnCardMovementRefusal | null {
  if (args.enabled) return null;
  if (!isContainedCurrency(args.currency)) return null;
  return NGN_CARD_MOVEMENT_REFUSAL;
}

/**
 * Is this card's currency subject to the containment at all?
 *
 * Exported so a caller can decide whether it even needs to read the control. That is not a
 * micro-optimisation: `cards/withdrawal.ts` serves both currencies, and a control read on
 * the USD path would make every USD withdrawal depend on a `bank_controls` query it has no
 * reason to make.
 *
 * Anything that is not recognisably USD is contained — see the note in
 * `ngnCardMovementRefusal` on why the unknown case refuses rather than falls through.
 */
export function isContainedCurrency(raw: string | null | undefined): boolean {
  const currency = String(raw ?? "").trim().toUpperCase();
  /*
   * An unknown or absent currency is treated as NGN — i.e. refused.
   *
   * The alternative is to fall through to "not NGN, therefore allowed", which turns a
   * missing column into permission to move unbacked money. `virtual_cards.currency`
   * defaults to USD in the schema, so this case should be unreachable; a containment gate
   * is the wrong place to rely on that.
   */
  return currency !== "USD";
}

/** HTTP status for the refusal: the capability is withdrawn, not the request malformed. */
export const NGN_CARD_MOVEMENT_HTTP_STATUS = 503;
