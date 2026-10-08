import { and, eq, sql } from "drizzle-orm";
import { transactions } from "@workspace/db";
import { db } from "../db";

export const PROVIDER_VERDICT_MAX = 200;

export const RECONCILIATION_NOTE_MAX = 500;

export function summariseProviderVerdict(
  raw: string | null | undefined,
  max = PROVIDER_VERDICT_MAX,
): string | null {
  if (raw === null || raw === undefined) return null;
  const flat = String(raw).replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export interface BillRefundRecord {
  transactionId: number;
  provider: string | null;
  providerReference?: string | null;
  evidence?: string | null;
  note: string;
}

function refundSet(record: BillRefundRecord): Record<string, unknown> {
  const evidence = summariseProviderVerdict(record.evidence);
  const note = summariseProviderVerdict(record.note, RECONCILIATION_NOTE_MAX);

  const set: Record<string, unknown> = { status: "refunded" };

  if (evidence) set.providerStatus = evidence;
  if (note) {
    set.reconciliationNote = sql`COALESCE(${transactions.reconciliationNote}, ${note})`;
  }
  if (record.providerReference) {
    set.gatewayTransactionReference = sql`COALESCE(${transactions.gatewayTransactionReference}, ${record.providerReference})`;
  }
  if (record.provider) {
    set.billProvider = sql`COALESCE(${transactions.billProvider}, ${record.provider})`;
  }

  return set;
}

export async function markBillRefunded(record: BillRefundRecord): Promise<void> {
  await db
    .update(transactions)
    .set(refundSet(record))
    .where(eq(transactions.id, record.transactionId));
}

export async function claimBillRefund(
  record: BillRefundRecord & {
    fromStatus?: string;
  },
): Promise<boolean> {
  const claimed = await db
    .update(transactions)
    .set(refundSet(record))
    .where(
      and(
        eq(transactions.id, record.transactionId),
        eq(transactions.status, record.fromStatus ?? "processing"),
      ),
    )
    .returning({ id: transactions.id });

  return claimed.length > 0;
}
