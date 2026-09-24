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
  description: string;
  newBalanceNgn: number;
  dedupeKey: string;
}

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
