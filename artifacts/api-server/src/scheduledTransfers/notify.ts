import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "../db";
import { notifyUser } from "../notifications/notifyUser";
import { bankTransferEmailHtml, sendEmail, transferReceivedEmailHtml, transferSentEmailHtml, formatNaira } from "../email";
import type { ScheduledTransferOutcome } from "./runner";

/**
 * Tells people what the scheduled-transfer runner did. Called after the money has committed, and
 * never throws: a failed notification must not look like a failed payment.
 */
export async function notifyScheduledTransferOutcomes(outcomes: ScheduledTransferOutcome[]): Promise<void> {
  for (const o of outcomes) {
    try {
      await notifyOne(o);
    } catch (err) {
      console.error(`[ScheduledTransfers] notification for schedule ${o.scheduleId} failed`, err);
    }
  }
}

async function notifyOne(o: ScheduledTransferOutcome): Promise<void> {
  const amount = formatNaira(o.amount);
  const to = o.recipientName || "your recipient";
  const key = `scheduled-transfer:${o.scheduleId}:${o.status}:${o.reference ?? Date.now()}`;
  const route = { actionType: "INTERNAL_ROUTE" as const, actionTarget: "/scheduled-transfers", actionLabel: "View schedule" };

  if (o.status === "succeeded") {
    await notifyUser({
      userId: o.userId,
      title: "Scheduled transfer sent",
      body: `${amount} went to ${to}.${o.scheduleFinished ? " That was the last payment on this schedule." : ""}`,
      type: "success",
      channelId: "transactions",
      dedupeKey: key,
      category: "MONEY",
      ...route,
    });
    if (o.kind === "external") {
      const [owner] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, o.userId));
      if (owner?.email) {
        await sendEmail({
          to: owner.email,
          subject: `Scheduled transfer of ${amount} sent to ${to}`,
          html: bankTransferEmailHtml({
            firstName: owner.firstName || "there",
            amount: o.amount,
            fee: o.fee ?? 0,
            accountName: o.recipientName || "",
            bankName: o.bankName || "",
            accountNumber: o.accountNumber || "",
            narration: o.note || "Scheduled transfer",
            newBalance: 0,
            reference: o.reference ?? null,
          }),
        }).catch(() => {});
      }
      return;
    }
    const [sender, recipient] = await Promise.all([
      db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, o.userId)).then((r) => r[0]),
      db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, o.toUserId!)).then((r) => r[0]),
    ]);
    const senderName = sender?.firstName || "PulsePay User";
    const recipientName = recipient?.firstName || o.recipientName || "PulsePay User";
    if (sender?.email) {
      await sendEmail({
        to: sender.email,
        subject: `Scheduled transfer of ${amount} sent to ${recipientName}`,
        html: transferSentEmailHtml({ firstName: senderName, amount: o.amount, recipientName, note: o.note || "", newBalance: o.senderNewBalance ?? 0, reference: o.reference }),
      }).catch(() => {});
    }
    if (recipient?.email) {
      await sendEmail({
        to: recipient.email,
        subject: `You received ${amount} from ${senderName}`,
        html: transferReceivedEmailHtml({ firstName: recipientName, amount: o.amount, senderName, note: o.note || "", newBalance: o.recipientNewBalance ?? 0, reference: o.reference }),
      }).catch(() => {});
    }
    return;
  }

  await notifyUser({
    userId: o.userId,
    title: o.status === "retrying" ? "Scheduled transfer delayed" : "Scheduled transfer not sent",
    body:
      o.status === "retrying"
        ? `We could not send ${amount} to ${to}. ${o.reason} We will try again in 3 hours.`
        : `We did not send ${amount} to ${to}. ${o.reason}${o.scheduleFinished ? "" : " Your schedule continues on its next date."}`,
    type: "warning",
    channelId: "transactions",
    dedupeKey: key,
    category: "MONEY",
    ...route,
  });
}
