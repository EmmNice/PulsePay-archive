import { and, desc, eq, isNotNull } from "drizzle-orm";
import { supportTicketMessages } from "@workspace/db";

import { db } from "../db";

export async function lastOutboundMessageId(ticketId: number): Promise<string | null> {
  const [row] = await db
    .select({ providerMessageId: supportTicketMessages.providerMessageId })
    .from(supportTicketMessages)
    .where(
      and(
        eq(supportTicketMessages.ticketId, ticketId),
        isNotNull(supportTicketMessages.providerMessageId),
      ),
    )
    .orderBy(desc(supportTicketMessages.id))
    .limit(1);
  return row?.providerMessageId ?? null;
}

export async function ticketIdForProviderMessageId(messageId: string): Promise<number | null> {
  const [row] = await db
    .select({ ticketId: supportTicketMessages.ticketId })
    .from(supportTicketMessages)
    .where(eq(supportTicketMessages.providerMessageId, messageId))
    .limit(1);
  return row?.ticketId ?? null;
}
