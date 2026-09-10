/**
 * Card lifecycle emails.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Nothing in src/cards/** sent an email. A card was created, failed to be created, or
 * was frozen by our own protection logic, and the only notification was a push — which
 * reaches nobody who has not installed the mobile app, nobody whose token Expo has
 * disabled, and nobody who has notifications switched off. For an event that stops a
 * customer's subscription from renewing, that is not enough.
 *
 * ── WHY A MODULE RATHER THAN CALLS AT EACH SITE ──────────────────────────────
 *
 * The four things every one of these emails needs — the recipient's address, their first
 * name, the card's last four digits, and a dedupe key that is stable for the event — are
 * the same four every time, and the card paths that need them (failures.ts, lifecycle.ts,
 * feeRecovery.ts and three routes) do not otherwise talk to the user table at all.
 * Inlining the lookup six times is six chances to key a dedupe on `Date.now()`, which
 * would silently disable the outbox's only duplicate protection.
 *
 * Every function here is fire-and-forget and swallows its own failures. These are called
 * from beside money movements — one of them from inside the freeze path — and an email
 * that can abort a freeze or a refund is a far worse defect than a missing email.
 */

import { eq } from "drizzle-orm";
import { users, virtualCards } from "@workspace/db";
import { db } from "../db.js";
import { queueEmail } from "../email/outbox.js";
import {
  cardCreatedEmailHtml,
  cardCreationFailedEmailHtml,
  cardDeclineFeeEmailHtml,
  cardFrozenEmailHtml,
  cardFundedEmailHtml,
  cardSpendEmailHtml,
  cardUnfrozenEmailHtml,
} from "../email.js";
import { formatMoney } from "../moneyFormat.js";

interface Recipient {
  email: string;
  firstName: string;
}

/** The customer's address and name, or null when there is nobody to write to. */
async function recipient(userId: string): Promise<Recipient | null> {
  const [row] = await db
    .select({ email: users.email, firstName: users.firstName })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.email) return null;
  return { email: row.email, firstName: row.firstName || "there" };
}

/**
 * The last four digits, from the masked number we already store.
 *
 * `maskedNumber` is the only card-number-shaped value in our database — the PAN is never
 * persisted — and it is already masked to `•••• •••• •••• 1234`. Falling back to the
 * provider's card id would be wrong rather than merely unhelpful: it is not a card number,
 * so "your card ending 4f2a" describes nothing the customer can match against a statement.
 */
function lastFourFrom(maskedNumber: string | null | undefined): string {
  const digits = (maskedNumber ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : "••••";
}

async function cardContext(
  cardId: string,
): Promise<{ userId: string; last4: string; currency: string | null; balance: number } | null> {
  const [row] = await db
    .select({
      userId: virtualCards.userId,
      maskedNumber: virtualCards.maskedNumber,
      currency: virtualCards.currency,
      balance: virtualCards.balance,
    })
    .from(virtualCards)
    .where(eq(virtualCards.cardId, cardId));
  if (!row) return null;
  return {
    userId: row.userId,
    last4: lastFourFrom(row.maskedNumber),
    /*
     * NOT `?? "USD"`.
     *
     * `virtual_cards.currency` is nullable, and a naira card whose column was never written
     * described itself to the customer in dollars — the default silently became a fact. An
     * unrecorded currency is now carried as `null` and `formatMoney` names it as unrecorded,
     * which is unlovely and true. See `moneyFormat.ts`.
     */
    currency: row.currency,
    balance: parseFloat(row.balance ?? "0"),
  };
}

/** A new card is live. */
export async function emailCardCreated(args: {
  userId: string;
  cardId: string;
  maskedNumber: string | null;
  currency: string;
  initialBalanceUsd: number;
  feeNgn: number;
}): Promise<void> {
  try {
    const to = await recipient(args.userId);
    if (!to) return;
    await queueEmail({
      // The card id, which exists exactly once. A retried create that returns the same
      // card cannot produce a second welcome email.
      dedupeKey: `card-created:${args.cardId}`,
      to: to.email,
      userId: args.userId,
      category: "card_created",
      subject: `Your ${args.currency} virtual card is ready`,
      html: cardCreatedEmailHtml({
        firstName: to.firstName,
        cardLast4: lastFourFrom(args.maskedNumber),
        currency: args.currency,
        initialBalance: args.initialBalanceUsd,
        feeNgn: args.feeNgn,
      }),
    });
  } catch (err) {
    console.error(`[CardEmail] created email failed for ${args.cardId}: ${String(err)}`);
  }
}

/**
 * Creation failed and the money is back.
 *
 * `attemptRef` rather than a card id, because there is no card — that is the whole event.
 * It must be the idempotency key or transaction reference of the attempt, so that a
 * retried request that fails again does not mail the customer twice about one attempt,
 * while a genuinely new attempt on another day does.
 */
export async function emailCardCreationFailed(args: {
  userId: string;
  attemptRef: string;
  refundedNgn: number;
  newBalanceNgn: number;
  reason?: string;
}): Promise<void> {
  try {
    const to = await recipient(args.userId);
    if (!to) return;
    await queueEmail({
      dedupeKey: `card-create-failed:${args.attemptRef}`,
      to: to.email,
      userId: args.userId,
      category: "card_create_failed",
      subject: "Virtual card creation failed — you've been refunded",
      html: cardCreationFailedEmailHtml({
        firstName: to.firstName,
        refundedNgn: args.refundedNgn,
        newBalance: args.newBalanceNgn,
        reason: args.reason,
      }),
    });
  } catch (err) {
    console.error(`[CardEmail] creation-failed email failed for ${args.userId}: ${String(err)}`);
  }
}

/**
 * The card was frozen to stop further decline fees.
 *
 * `episodeKey` is supplied by the caller rather than derived here, and must identify the
 * freeze EPISODE. In failures.ts that is the decline streak, which resets when the
 * customer tops up — so a card frozen, funded, and frozen again is a genuinely new event
 * and notifies again, while a merchant retrying four times against an already-frozen card
 * does not send four emails. Telling somebody four times about one fault reads as four
 * faults. A date-based key gets the first case wrong; a per-decline key gets the second
 * wrong. Both mistakes were made in the push version of this before the streak was used.
 */
export async function emailCardFrozen(args: {
  userId: string;
  cardId: string;
  episodeKey: string;
}): Promise<void> {
  try {
    const [to, card] = await Promise.all([recipient(args.userId), cardContext(args.cardId)]);
    if (!to) return;
    await queueEmail({
      dedupeKey: `card-frozen:${args.cardId}:${args.episodeKey}`,
      to: to.email,
      userId: args.userId,
      category: "card_frozen",
      subject: "Your card was paused to prevent further fees",
      html: cardFrozenEmailHtml({
        firstName: to.firstName,
        cardLast4: card?.last4 ?? "••••",
        cardBalanceUsd: card?.balance,
      }),
    });
  } catch (err) {
    console.error(`[CardEmail] frozen email failed for ${args.cardId}: ${String(err)}`);
  }
}

/** The card works again. */
export async function emailCardUnfrozen(args: {
  userId: string;
  cardId: string;
  episodeKey: string;
  automatic: boolean;
}): Promise<void> {
  try {
    const [to, card] = await Promise.all([recipient(args.userId), cardContext(args.cardId)]);
    if (!to) return;
    await queueEmail({
      dedupeKey: `card-unfrozen:${args.cardId}:${args.episodeKey}`,
      to: to.email,
      userId: args.userId,
      category: "card_unfrozen",
      subject: "Your card is active again",
      html: cardUnfrozenEmailHtml({
        firstName: to.firstName,
        cardLast4: card?.last4 ?? "••••",
        cardBalanceUsd: card?.balance,
        automatic: args.automatic,
      }),
    });
  } catch (err) {
    console.error(`[CardEmail] unfrozen email failed for ${args.cardId}: ${String(err)}`);
  }
}

/**
 * A declined payment that cost the customer a fee.
 *
 * Keyed on the provider's event key for the decline, which is the same value the
 * `UNIQUE (provider, provider_event_key)` constraint on `card_failures` uses to stop a
 * redelivered webhook charging twice. Reusing it means the email cannot be sent twice for
 * one decline either, and the two protections cannot disagree.
 */
export async function emailCardDeclineFee(args: {
  userId: string;
  cardId: string;
  providerEventKey: string;
  merchant?: string | null;
  attemptedAmount?: number | null;
  attemptedCurrency?: string | null;
  feeUsd: number;
  feeNgn: number;
  charged: boolean;
}): Promise<void> {
  try {
    const [to, card] = await Promise.all([recipient(args.userId), cardContext(args.cardId)]);
    if (!to) return;
    await queueEmail({
      dedupeKey: `card-decline-fee:${args.providerEventKey}`,
      to: to.email,
      userId: args.userId,
      category: "card_decline_fee",
      subject: `Payment declined — $${args.feeUsd.toFixed(2)} decline fee`,
      html: cardDeclineFeeEmailHtml({
        firstName: to.firstName,
        cardLast4: card?.last4 ?? "••••",
        merchant: args.merchant,
        attemptedAmount: args.attemptedAmount,
        attemptedCurrency: args.attemptedCurrency,
        feeNgn: args.feeNgn,
        feeUsd: args.feeUsd,
        charged: args.charged,
      }),
    });
  } catch (err) {
    console.error(`[CardEmail] decline-fee email failed for ${args.cardId}: ${String(err)}`);
  }
}


/**
 * A merchant charge that went through.
 *
 * `cardSpendEmailHtml` has existed, imported and unused, since it was written. This is the
 * "card subscription / merchant charge" notice — and it is the one that catches fraud,
 * because a card the customer is not carrying and cannot see being used is one whose misuse
 * they can only learn about from us. The template says so and offers the freeze.
 *
 * Only for a settled DEBIT. A decline has its own notice, a reversal is a credit, and a
 * funding is announced by `emailCardFunded`.
 */
export async function emailCardSpend(args: {
  userId: string;
  cardId: string;
  /** The amount charged, in the currency the issuer reported it in. */
  amount: number;
  /** That currency, taken from the webhook payload. Never defaulted. */
  currency: string | null;
  merchant: string | null;
  reference: string;
  providerEventKey: string;
}): Promise<void> {
  try {
    const [to, card] = await Promise.all([recipient(args.userId), cardContext(args.cardId)]);
    if (!to) return;
    await queueEmail({
      /*
       * The provider's transaction id, which is also what `card_webhook_events` dedupes
       * redeliveries on. A redelivered charge webhook must not mail the customer a second
       * time about one purchase — that reads as being charged twice, which is precisely the
       * alarm this email is supposed to raise honestly.
       */
      dedupeKey: `card-spend:${args.providerEventKey}`,
      to: to.email,
      userId: args.userId,
      category: "card_spend",
      subject: `Card charged ${formatMoney(args.amount, args.currency)}${args.merchant ? ` at ${args.merchant}` : ""}`,
      html: cardSpendEmailHtml({
        firstName: to.firstName,
        amount: args.amount,
        currency: args.currency,
        merchant: args.merchant || "Online merchant",
        cardLast4: card?.last4 ?? "••••",
        reference: args.reference,
      }),
    });
  } catch (err) {
    console.error(`[CardEmail] spend email failed for ${args.cardId}: ${String(err)}`);
  }
}

/**
 * The card was topped up from the naira wallet.
 *
 * `amount` and `newCardBalance` are in the CARD's currency, and `currency` says which that
 * is. They were named `amountUsd`/`newCardBalanceUsd` and rendered with a hardcoded `$`, so a
 * ₦1,000 top-up of a naira card sent the customer a receipt headed "Card funded — $1,000.00"
 * with a new balance of "$1,001.00". The caller has always passed the card's own currency —
 * see `passThroughNgnQuote` — so only the rendering was wrong, and only because the parameter
 * name asserted a currency the value did not carry.
 */
export async function emailCardFunded(args: {
  userId: string;
  cardId: string;
  amount: number;
  /** The card's currency, from the card row. Never defaulted. */
  currency: string | null;
  newCardBalance: number;
  reference: string;
}): Promise<void> {
  try {
    const [to, card] = await Promise.all([recipient(args.userId), cardContext(args.cardId)]);
    if (!to) return;
    await queueEmail({
      // The funding's own reference. A retry replayed by the idempotency middleware carries
      // the same one, so it cannot produce a second receipt.
      dedupeKey: `card-funded:${args.reference}`,
      to: to.email,
      userId: args.userId,
      category: "card_funded",
      subject: `Card funded — ${formatMoney(args.amount, args.currency)}`,
      html: cardFundedEmailHtml({
        firstName: to.firstName,
        amount: args.amount,
        currency: args.currency,
        cardLast4: card?.last4 ?? "••••",
        newCardBalance: args.newCardBalance,
      }),
    });
  } catch (err) {
    console.error(`[CardEmail] funded email failed for ${args.cardId}: ${String(err)}`);
  }
}
