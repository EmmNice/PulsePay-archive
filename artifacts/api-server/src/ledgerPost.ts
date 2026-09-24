import { sql } from "drizzle-orm";

import { db } from "./db";
import { toKobo } from "./money";

const POST_PAIR_SQL = (opts: {
  ref: string;
  kind: string;
  debitCode: string;
  creditCode: string;
  amountMinor: number;
  sourceTable: string;
  sourceId: string;
  metadata: Record<string, unknown>;
}) => sql`
  WITH dr AS (
    SELECT ledger_account_id(${opts.debitCode}, ${accountTypeOf(opts.debitCode)}, 'NGN', 'PLATFORM', NULL, true) AS id
  ), cr AS (
    SELECT ledger_account_id(${opts.creditCode}, ${accountTypeOf(opts.creditCode)}, 'NGN', 'PLATFORM', NULL, true) AS id
  )
  SELECT ledger_post_pair(
    ${opts.ref}, ${opts.kind}, now(), ${opts.sourceTable}, ${opts.sourceId},
    (SELECT id FROM dr), (SELECT id FROM cr),
    ${opts.amountMinor}::bigint, 'NGN', ${JSON.stringify(opts.metadata)}::jsonb
  ) AS posted
`;

function accountTypeOf(code: string): string {
  if (code.startsWith("cash:") || code.startsWith("asset:")) return "ASSET";
  if (code.startsWith("liability:")) return "LIABILITY";
  if (code.startsWith("income:")) return "INCOME";
  if (code.startsWith("expense:")) return "EXPENSE";
  return "EQUITY";
}

export interface PlatformPairInput {
  ref: string;
  kind: string;
  debitCode: string;
  creditCode: string;
  amountMinor: number;
  sourceTable: string;
  sourceId: string;
  metadata?: Record<string, unknown>;
}

export async function postPlatformPair(input: PlatformPairInput): Promise<boolean> {
  if (!Number.isFinite(input.amountMinor) || input.amountMinor <= 0) return false;
  try {
    const result: any = await db.execute(
      POST_PAIR_SQL({
        ref: input.ref,
        kind: input.kind,
        debitCode: input.debitCode,
        creditCode: input.creditCode,
        amountMinor: Math.round(input.amountMinor),
        sourceTable: input.sourceTable,
        sourceId: input.sourceId,
        metadata: input.metadata ?? {},
      }),
    );
    const rows = (result?.rows ?? result) as Array<{ posted: string | number }>;
    return Number(rows?.[0]?.posted ?? 0) !== 0;
  } catch (e: any) {
    console.error(
      `[Ledger] platform pair ${input.ref} (${input.debitCode} → ${input.creditCode}) failed: ${e?.message}`,
    );
    return false;
  }
}

export async function postTransferSettlement(args: {
  transferId: number;
  amount: string | number;
  fee: string | number;
}): Promise<void> {
  const { transferId } = args;
  let amountMinor = 0;
  let feeMinor = 0;
  try {
    amountMinor = toKobo(args.amount as any);
    feeMinor = toKobo((args.fee ?? 0) as any);
  } catch (e: any) {
    console.error(`[Ledger] transfer ${transferId} settlement not journalled — bad amount: ${e?.message}`);
    return;
  }

  await postPlatformPair({
    ref: `settle:transfer:${transferId}`,
    kind: "transfer_settlement",
    debitCode: "asset:payouts_in_flight",
    creditCode: "cash:psb:float",
    amountMinor,
    sourceTable: "bank_transfers",
    sourceId: String(transferId),
    metadata: { transfer_id: transferId, leg: "payout" },
  });

  if (feeMinor > 0) {
    await postPlatformPair({
      ref: `settle:transfer:${transferId}:fee`,
      kind: "transfer_fee",
      debitCode: "asset:payouts_in_flight",
      creditCode: "income:fees",
      amountMinor: feeMinor,
      sourceTable: "bank_transfers",
      sourceId: String(transferId),
      metadata: { transfer_id: transferId, leg: "fee" },
    });
  }
}
