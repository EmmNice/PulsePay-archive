import { eq } from "drizzle-orm";
import { users, virtualCards } from "@workspace/db";
import { db } from "../db.js";
import { queueEmail, type QueueOutcome } from "../email/outbox.js";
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

async function recipient(userId: string): Promise<Recipient | null> {
  const [row] = await db
    .select({ email: users.email, firstName: users.firstName })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.email) return null;
  return { email: row.email, firstName: row.firstName || "there" };
}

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
    currency: row.currency,
    balance: parseFloat(row.balance ?? "0"),
  };
}

export async function emailCardCreated(args: {
  userId: string;
  cardId: string;
  maskedNumber: string | null;
  currency: string;
  initialBalanceUsd: number;
  feeNgn: number;
}): Promise<QueueOutcome> {
  try {
    const to = await recipient(args.userId);
    if (!to) return { queued: false, duplicate: false, error: "no recipient" };
    return await queueEmail({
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
    const error = String(err).slice(0, 300);
    console.error(`[CardEmail] created email failed for ${args.cardId}: ${error}`);
    return { queued: false, duplicate: false, error };
  }
}

export async function emailCardCreationFailed(args: {
  userId: string;
  attemptRef: string;
  refundedNgn: number;
  newBalanceNgn: number;
  reason?: string;
}): Promise<QueueOutcome> {
  try {
    const to = await recipient(args.userId);
    if (!to) return { queued: false, duplicate: false, error: "no recipient" };
    return await queueEmail({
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
    const error = String(err).slice(0, 300);
    console.error(`[CardEmail] creation-failed email failed for ${args.userId}: ${error}`);
    return { queued: false, duplicate: false, error };
  }
}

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

export async function emailCardSpend(args: {
  userId: string;
  cardId: string;
  amount: number;
  currency: string | null;
  merchant: string | null;
  reference: string;
  providerEventKey: string;
}): Promise<void> {
  try {
    const [to, card] = await Promise.all([recipient(args.userId), cardContext(args.cardId)]);
    if (!to) return;
    await queueEmail({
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

export async function emailCardFunded(args: {
  userId: string;
  cardId: string;
  amount: number;
  currency: string | null;
  newCardBalance: number;
  reference: string;
}): Promise<void> {
  try {
    const [to, card] = await Promise.all([recipient(args.userId), cardContext(args.cardId)]);
    if (!to) return;
    await queueEmail({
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
