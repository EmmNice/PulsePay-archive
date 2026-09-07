/**
 * Reading a Swerv `card.charges` payload.
 * ─────────────────────────────────────────────────────────────────────────────
 * Pure, and separate from the handler, for the reason the bug below existed: the handler imports the
 * database, so nothing in it could be tested against Swerv's published sample without standing up
 * PGlite — and the tests that did exist all used hand-written fixtures instead.
 *
 * ## The bug this module is the fix for
 *
 * `handleCardCharge` resolved the card with `data.card_id ?? data.id`. Swerv's real payload has no
 * top-level `card_id`, and its `data.id` is the FEE transaction's identifier (`txn_…`) — so every
 * live delivery looked up a card by a transaction id, found none, and returned
 * `{ status: "ignored", note: "card txn_… is not in virtual_cards" }`.
 *
 * Every decline fee and cross-border fee Swerv charged us went unrecorded, behind a log line that
 * reads like a legitimate skip. The eleven tests around it passed because each one invented a
 * top-level `card_id`: they asserted our assumption about the payload rather than the payload.
 */
import type { SwervCardChargeEventData } from "./types.js";

/**
 * The provider card id a `card.charges` payload refers to.
 *
 * Nested form first, because that is what Swerv actually sends. The flat `card_id` is kept as a
 * fallback rather than removed — other charge payloads may carry it, and tolerating both costs
 * nothing.
 *
 * `data.id` is deliberately NOT consulted. On this event it identifies the fee transaction debited
 * from the business wallet, and treating it as a card id is either a guaranteed miss or — if a fee id
 * ever collided with a real provider card id — a fee booked against another customer's card.
 */
export function chargeCardId(data: SwervCardChargeEventData): string | undefined {
  const nested = typeof data.card?.id === "string" ? data.card.id.trim() : "";
  if (nested) return nested;
  const flat = typeof data.card_id === "string" ? data.card_id.trim() : "";
  return flat || undefined;
}

/**
 * Is this charge one PulsePay pays rather than the cardholder?
 *
 * `funding_source: BUSINESS_WALLET` is the whole point of the event. Swerv's docs are explicit that
 * `card.charges` "is not emitted when the fee is successfully taken directly from the card" — so its
 * arrival means the fee landed on us, and it is recorded as a provider cost rather than passed on.
 *
 * Defaults to true when the field is absent, because that is the only case the event is documented to
 * cover. Reading a missing `funding_source` as "the cardholder paid" would silently stop recording a
 * cost we are in fact bearing.
 */
export function isBusinessWalletCharge(data: SwervCardChargeEventData): boolean {
  const source = String(data.funding_source ?? "").trim().toUpperCase();
  return source === "" || source === "BUSINESS_WALLET";
}
