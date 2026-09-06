/**
 * Generic wallet inflow and outflow alerts.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS, GIVEN THE SPECIFIC TEMPLATES ALREADY DO
 *
 * Most money movements already have a purpose-built email: a transfer out gets
 * `transferSentEmailHtml`, a bill gets `billPaidEmailHtml`, an inbound bank credit gets
 * `depositReceivedEmailHtml`. Those are better than a generic alert wherever they apply,
 * because they can name the meter number, the smartcard, the beneficiary bank.
 *
 * This is for the movements that have no such template and were therefore silent. The
 * first of them is a card withdrawal settling: `POST /cards/:id/withdraw` answers
 * `{ message }` because the issuer's response cannot confirm the funds moved, so the naira
 * arrives whenever the settlement webhook does — minutes or hours later, with the customer
 * having closed the screen long before. They were told "we're processing it", and then
 * nothing at all.
 *
 * `debitAlertEmailHtml` and `creditAlertEmailHtml` were written for this and had never been
 * invoked. This module is the missing half, not a replacement for the specific ones — a
 * movement that already has a tailored email must NOT also get one of these, or the
 * customer is told twice about one transaction and reasonably counts two.
 */

import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "../db.js";
import { queueEmail } from "./outbox.js";
import { creditAlertEmailHtml } from "../email.js";

async function recipient(userId: string): Promise<{ email: string; firstName: string } | null> {
  const [row] = await db
    .select({ email: users.email, firstName: users.firstName })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.email) return null;
  return { email: row.email, firstName: row.firstName || "there" };
}

function naira(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface WalletAlertInput {
  userId: string;
  amountNgn: number;
  /** What the customer should recognise this as, e.g. "Withdrawal from USD card ···4242". */
  description: string;
  newBalanceNgn: number;
  /**
   * Stable identifier for the movement — a transaction id or a claimed row id. Never a
   * timestamp: the unique index on `dedupe_key` is the only thing standing between a
   * retried handler and a customer being told twice that money left their account.
   */
  dedupeKey: string;
}

/** Money arrived. */
export async function emailWalletCredit(input: WalletAlertInput): Promise<void> {
  try {
    const to = await recipient(input.userId);
    if (!to) return;
    await queueEmail({
      dedupeKey: `credit-alert:${input.dedupeKey}`,
      to: to.email,
      userId: input.userId,
      category: "credit_alert",
      subject: `Credit alert — ${naira(input.amountNgn)}`,
      html: creditAlertEmailHtml({
        firstName: to.firstName,
        amount: input.amountNgn,
        description: input.description,
        newBalance: input.newBalanceNgn,
      }),
    });
  } catch (err) {
    console.error(`[WalletAlert] credit email failed for ${input.userId}: ${String(err)}`);
  }
}

/*
 * There is deliberately no `emailWalletDebit` here yet.
 *
 * One was written and then removed, because nothing could honestly call it. Every outflow
 * PulsePay currently performs already has a specific, better template — transfers, bills,
 * airtime, data, electricity, cable, card funding — and adding a generic debit alert
 * alongside one of those tells the customer twice about one transaction.
 *
 * The single genuine candidate is the recurring card maintenance fee, which has no email at
 * all. It is not wired here because `cards/feeWaterfall.ts` may take that fee from the CARD
 * balance, the wallet, or both, and a "debit alert" naming a wallet balance that was not the
 * source is worse than no alert: it tells the customer money left an account it did not
 * leave. Wiring it needs the waterfall's source split reported per charge, which is a
 * change to that module and not to this one.
 *
 * `debitAlertEmailHtml` is listed in the template-wiring audit's UNWIRED set with this
 * reasoning, rather than being laundered into "wired" by a wrapper nothing calls.
 */
