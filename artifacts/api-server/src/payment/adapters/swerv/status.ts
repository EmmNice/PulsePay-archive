/**
 * Mapping Swerv's card state onto PulsePay's card status vocabulary.
 *
 * ## Why this is not a one-line cast
 *
 * Swerv reports card state across **two** independent fields on
 * `TypesBusinessVirtualCard`:
 *
 *   status: string    — lifecycle ("ACTIVE" is the only value any documented
 *                       sample shows; the spec does not enumerate the rest)
 *   freeze: boolean   — whether the card is currently frozen
 *
 * A frozen Swerv card is, per the provider's own webhook samples, still
 * `status: "ACTIVE"` — the freeze lives entirely in the boolean. So the obvious
 * `normalizeProviderCardStatus(card.status)` reports a frozen card as `active`,
 * which is precisely the failure `cards/status.ts` was written to prevent: a card
 * PulsePay believes is spendable while the issuer is refusing transactions on it,
 * or worse, the reverse — a card the customer froze that we then show as active
 * and let them fund.
 *
 * `mapSwervCardStatus` therefore reads both fields, in a defined precedence.
 *
 * ## Precedence, and why it is this order
 *
 * 1. **Terminated wins over everything.** Termination is irreversible in
 *    PulsePay's state machine (`canTransition` makes it terminal). A terminated
 *    card that also carries `freeze: true` is terminated, not frozen — reporting
 *    it as frozen would offer the customer an "Unfreeze" button for a card that
 *    no longer exists.
 * 2. **`freeze: true` wins over an ACTIVE status.** This is the case above.
 * 3. **A recognised settled status.** Delegated to `normalizeProviderCardStatus`
 *    so PulsePay has one vocabulary table, not two.
 * 4. **A recognised in-progress status → `pending`.** Swerv's issuance is
 *    asynchronous: `POST /cards` returns only a `card_id`, and the Set Card PIN
 *    page states that the `card.created` webhook is what confirms issuance
 *    completed. A card read in that window is genuinely not yet usable, and
 *    `pending` is the status both PulsePay clients already render as
 *    "Activating…".
 * 5. **Anything else → `null`.** Never guess. A null tells the caller to log the
 *    raw value and change nothing, which is what `cards/lifecycle.ts`'s
 *    reconciler already does with an unrecognised provider status.
 */

import {
  normalizeProviderCardStatus,
  type SettledCardStatus,
} from "../../../cards/status.js";
import type { VirtualCardStatus } from "../../types/dtos.js";
import type { SwervVirtualCard } from "./types.js";

/**
 * Provider vocabulary meaning "this card is still being brought into existence".
 *
 * Separators are stripped before comparison, matching the normalisation in
 * `cards/status.ts`, so "in-progress", "in progress" and "inprogress" all match.
 */
const IN_PROGRESS = new Set([
  "pending",
  /*
   * `approved` is the second rung of Swerv's ladder, confirmed by their technical team:
   * PENDING → APPROVED → (ACTIVE | FAILED) → (FREEZE | TERMINATE).
   *
   * It was missing, and its absence was a real inconsistency rather than a gap in tolerance.
   * `cards/status.ts`'s `classifyProviderIssuanceStatus("APPROVED")` correctly answers
   * `"provisioning"`, while this function — the one the adapter and the reconciler actually
   * use for a card OBJECT — fell through every branch and returned `null`. So the two layers
   * disagreed about the same provider string, and the docblock below promising "a recognised
   * in-progress status → pending" was not true of the one status most likely to be seen
   * mid-issuance.
   *
   * `null` fails safe (leave local state alone, log the raw value), which is why nothing broke
   * loudly — but it also means a card sitting at APPROVED never reached the `pending` state the
   * UI renders as "Activating…", so the customer saw nothing at all while Swerv worked.
   *
   * NOT active, deliberately. `swervStatusVocabulary.test.ts` calls that "the subtlest trap in
   * the ladder": mapping APPROVED to active would hand the customer a card number that does
   * not work yet.
   */
  "approved",
  "processing",
  "inprogress",
  "initiated",
  "initiating",
  "creating",
  "created",
  "queued",
  "new",
  "awaitingactivation",
  "provisioning",
]);

function canonical(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}

/**
 * True when the provider's status string means "not finished issuing yet".
 *
 * Exported for the webhook handler, which sees the same vocabulary on
 * `card.created` payloads.
 */
export function isSwervInProgressStatus(raw: unknown): boolean {
  return IN_PROGRESS.has(canonical(raw));
}

/**
 * Map a Swerv card object onto a PulsePay card status.
 *
 * Returns `null` when Swerv's `status` is a value we do not recognise **and**
 * `freeze` does not settle the question. Callers must treat null as "leave local
 * state alone and record the raw value".
 *
 * @param card the card object from `GET /cards/{id}` or `GET /cards`
 */
export function mapSwervCardStatus(card: SwervVirtualCard): VirtualCardStatus | null {
  const settled = normalizeProviderCardStatus(card.status);

  // 1. Termination is final and outranks the freeze flag.
  if (settled === "terminated") return "terminated";

  // 2. The freeze boolean is authoritative for frozen-ness, because Swerv leaves
  //    `status` as ACTIVE on a frozen card.
  if (card.freeze === true) return "frozen";

  // 3. A recognised settled status. `freeze === false` at this point, so an
  //    issuer-reported "frozen"/"blocked" status still maps to frozen — the two
  //    fields disagreeing is worth honouring in the protective direction.
  if (settled) return settled;

  // 4. Still being issued.
  if (isSwervInProgressStatus(card.status)) return "pending";

  // 5. Unknown. Say so.
  return null;
}

/**
 * The same mapping for the freeze/unfreeze/terminate confirmations, which return
 * only `{ message }` and therefore carry no status at all.
 *
 * PulsePay's `cards/lifecycle.ts` already models "we asked, we do not yet know"
 * as a `*_pending` local status with a `syncStatus`, and settles it either from
 * the call's success or from the reconciler. So the adapter reports the status it
 * *intended* on a successful call, and the lifecycle layer decides how much to
 * trust that. This helper exists to make that intent explicit at each call site
 * rather than repeating a literal.
 */
export function intendedStatusAfter(
  operation: "freeze" | "unfreeze" | "terminate",
): SettledCardStatus {
  switch (operation) {
    case "freeze":
      return "frozen";
    case "unfreeze":
      return "active";
    case "terminate":
      return "terminated";
  }
}

export type SwervFundingStatus =
  | "SUCCESS"
  | "PENDING"
  | "DECLINED"
  | "FAILED"
  | "REVERSED"
  | "UNKNOWN";

/**
 * Classify a raw Swerv funding status for money application.
 *
 * This is intentionally narrower than `mapSwervTransactionStatus`: APPROVED/AUTHORIZED are
 * useful lifecycle evidence but are not settlement, so they must never consume the one-time
 * funding balance claim. Only words that unambiguously describe completion map to SUCCESS.
 */
export function mapSwervFundingStatus(raw: unknown): SwervFundingStatus {
  switch (canonical(raw)) {
    case "completed":
    case "success":
    case "successful":
    case "settled":
      return "SUCCESS";
    case "approved":
    case "authorized":
    case "authorised":
    case "pending":
    case "processing":
      return "PENDING";
    case "declined":
    case "rejected":
      return "DECLINED";
    case "failed":
    case "cancelled":
    case "canceled":
    case "expired":
      return "FAILED";
    case "reverse":
    case "reversed":
    case "reversal":
      return "REVERSED";
    default:
      return "UNKNOWN";
  }
}

/**
 * Normalise a Swerv card *transaction* status onto a stable vocabulary for
 * PulsePay's `card_transactions.status` column.
 *
 * Swerv's documented values are APPROVED, DECLINED, COMPLETED, FAILED and
 * REVERSE — note `REVERSE`, not `REVERSED`, which is the provider's spelling and
 * the reason a naive `=== "REVERSED"` check would never fire.
 *
 * The mapping is deliberately conservative: an unrecognised status becomes
 * `"UNKNOWN"` rather than being assumed successful. A transaction wrongly
 * recorded as SUCCESS is a ledger entry nobody will revisit.
 */
export function mapSwervTransactionStatus(raw: unknown): string {
  switch (canonical(raw)) {
    case "approved":
    case "completed":
    case "success":
    case "successful":
      return "SUCCESS";
    case "declined":
      return "DECLINED";
    case "failed":
      return "FAILED";
    case "reverse":
    case "reversed":
    case "reversal":
      return "REVERSED";
    case "pending":
    case "processing":
      return "PENDING";
    default:
      return "UNKNOWN";
  }
}

/**
 * Map a Swerv transaction `type` (DEBIT | CREDIT) and `category`
 * (FUNDING | WITHDRAW | Transaction) onto PulsePay's `card_transactions.type`
 * vocabulary (DEBIT | CREDIT | FEE | REVERSAL).
 *
 * Category is checked before type because a FUNDING row is a credit to the card
 * regardless of how the provider signs it, and because `Transaction` — Swerv's
 * label for ordinary card spend — is the case that must land on DEBIT.
 */
export function mapSwervTransactionType(rawType: unknown, rawCategory: unknown): string {
  const category = canonical(rawCategory);
  const type = canonical(rawType);

  if (category === "funding") return "CREDIT";
  if (category === "withdraw" || category === "withdrawal") return "DEBIT";

  if (type === "credit") return "CREDIT";
  if (type === "debit") return "DEBIT";

  // Unknown pairing: DEBIT is the safe default for a card ledger, because
  // treating an unknown movement as money leaving understates the balance rather
  // than inventing spendable funds.
  return "DEBIT";
}

/**
 * Whether this transaction is Swerv settling a card WITHDRAWAL, as opposed to card spend.
 *
 * The distinction decides whether an event confirms one of PulsePay's own pending
 * withdrawals — and therefore whether a customer's wallet gets credited — so it is read
 * from the explicit category rather than inferred from the amount or the direction. An
 * ordinary card purchase is also a DEBIT of an arbitrary amount, and treating one as a
 * withdrawal confirmation would pay a customer for money they spent at a merchant.
 *
 * Returns false for anything unrecognised. The consequence of a false negative is a
 * withdrawal that stays pending until reconciliation; the consequence of a false positive
 * is an unearned credit. Those are not symmetric.
 */
export function isSwervWithdrawalCategory(rawCategory: unknown): boolean {
  const category = canonical(rawCategory);
  return category === "withdraw" || category === "withdrawal";
}

/**
 * Whether a `card.transaction` event is a card FUNDING.
 *
 * The counterpart to `isSwervWithdrawalCategory`, and needed for the opposite reason. A
 * withdrawal event is intercepted so it can SETTLE a pending row PulsePay is waiting on. A
 * funding event is intercepted so it can be IGNORED when PulsePay already recorded it — Swerv
 * confirmed funding settles in the `POST /cards/{id}/fund` response, so by the time this arrives
 * the balance has already been credited, and the webhook's relative delta would add it again.
 *
 * Spelled out as its own predicate rather than an inline `=== "funding"` so both category tests
 * normalise identically. `mapSwervTransactionType` already keys `CREDIT` off the same value, and
 * three separate spellings of the same comparison is how they end up disagreeing.
 */
export function isFundingCategory(rawCategory: unknown): boolean {
  const category = canonical(rawCategory);
  return category === "funding" || category === "fund";
}


/**
 * Is this provider error really just "that is already the case"?
 *
 * ## The bug this exists for
 *
 * A customer froze their dollar card, then could not unfreeze it, and could not freeze it again
 * either. The card face read FROZEN BY YOU and both controls had vanished.
 *
 * What the ledger and the provider actually said:
 *
 *     PulsePay: status=unfreeze_pending  providerStatus=frozen  sync=FAILED
 *               lastError="unfreezeVirtualCard: card is already unfrozen"
 *     Swerv:    GET /cards/card_19Lrk… → { "status": "ACTIVE" }
 *
 * The card was ACTIVE at the issuer the whole time. Swerv refuses `POST /cards/{id}/unfreeze` on a
 * card that is not frozen, with a 400 — and PulsePay read that 400 as "the unfreeze failed", left
 * the row in `unfreeze_pending`, and then `cardStateOf` reported `unfreeze_pending` as
 * FROZEN_BY_CUSTOMER. So a perfectly usable card was displayed as frozen and made unusable by the
 * very error that said it was not frozen.
 *
 * ## Why "already" is success
 *
 * These three operations are requests for a STATE, not for an event: freeze means "let this card be
 * frozen". If the provider says it already is, the intent is satisfied and there is nothing to
 * retry — retrying is what produced four failed attempts and an exponential backoff measured in
 * hours. This is the same reasoning `lifecycle.transition` already applies locally when a card is
 * in the target settled state; it simply had no way to recognise the provider saying it.
 *
 * ## Why the match is per-operation and narrow
 *
 * The phrase has to agree with the operation that produced it. "Already unfrozen" in response to a
 * FREEZE is not success — it is the provider contradicting us, which must stay a failure so the
 * reconciler investigates. Matching "already" alone would silently settle a card into whatever we
 * happened to be asking for.
 */
export function describesAlreadyInTargetState(
  operation: "freeze" | "unfreeze" | "terminate",
  message: string | null | undefined,
): boolean {
  const text = String(message ?? "").toLowerCase();
  if (!text.includes("already")) return false;

  switch (operation) {
    case "freeze":
      // Swerv's own wording is "card is already frozen"; the others cover the vocabulary its
      // status endpoint uses for the same state, in case the error text follows it.
      return /already\s+(?:been\s+)?(?:frozen|blocked|locked|suspended|inactive)/.test(text);
    case "unfreeze":
      return /already\s+(?:been\s+)?(?:unfrozen|unblocked|active|activated|enabled)/.test(text);
    case "terminate":
      return /already\s+(?:been\s+)?(?:terminated|deleted|closed|cancelled|canceled)/.test(text);
  }
}


/**
 * Did the provider say it has DONE this, or only that it will?
 *
 * Swerv answers a freeze with `{ "message": "Card frozen is processing" }`. That is an
 * acknowledgement. Measured against the live sandbox, the card object still read
 * `{ "freeze": false, "status": "ACTIVE" }` more than a minute later — the instruction was accepted
 * and never applied.
 *
 * PulsePay was reading that acknowledgement as confirmation and recording `frozen` /
 * `syncStatus: CONFIRMED`, so a customer who froze a card they believed compromised saw a frozen
 * card while the issuer would still authorise a payment on it. The state machine already models
 * "asked, not yet confirmed" properly — a `*_pending` status that is unusable, settled later by the
 * reconciler or the `card.freezed` webhook. It simply had no way to be told.
 *
 * Matched on the provider's wording because Swerv sends no status and no code with these calls. Kept
 * deliberately broad on the progressive/queued vocabulary and narrow on everything else: reading a
 * genuine confirmation as "pending" costs one reconciliation pass, while reading an acknowledgement
 * as a confirmation is the bug above.
 */
export function describesAcceptedNotConfirmed(message: string | null | undefined): boolean {
  const text = String(message ?? "").toLowerCase();
  if (!text) return false;
  return /\b(is |being |currently )?(processing|queued|in progress|in-progress|pending|scheduled|submitted)\b/.test(
    text,
  );
}
