/**
 * Email threading lookups for support cases.
 *
 * Its own module to avoid an import cycle: `notify.ts` needs the last outbound
 * message id to thread a reply, `inboundEmail.ts` needs the reverse lookup, and
 * `inboundEmail.ts` imports `TicketService`, which imports `notify.ts`. Putting
 * either helper in `inboundEmail.ts` closes that loop, and a cycle through
 * TicketService is the kind that resolves to `undefined` at runtime in a bundle
 * rather than failing at build time.
 *
 * Depends only on the database and the schema. No TicketService, no provider.
 */

import { and, desc, eq, isNotNull } from "drizzle-orm";
import { supportTicketMessages } from "@workspace/db";

import { db } from "../db";

/**
 * The provider message id of the most recent email we SENT on this case.
 *
 * Used as `In-Reply-To` on the next outbound email so the customer's mail client
 * groups the conversation, and so their reply carries a header we can match back to
 * this case.
 */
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

/** The case a given provider message id belongs to, or null. */
export async function ticketIdForProviderMessageId(messageId: string): Promise<number | null> {
  const [row] = await db
    .select({ ticketId: supportTicketMessages.ticketId })
    .from(supportTicketMessages)
    .where(eq(supportTicketMessages.providerMessageId, messageId))
    .limit(1);
  return row?.ticketId ?? null;
}
