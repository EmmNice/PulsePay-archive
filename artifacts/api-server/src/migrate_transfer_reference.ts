import { sql } from "drizzle-orm";
import { db } from "./db.js";
import { generatePublicReference } from "./transfers/publicReference.js";

export const TRANSFER_REFERENCE_DDL: string[] = [
  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS public_reference text`,

  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_transaction_id integer`,

  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_requested_by varchar`,
  `ALTER TABLE bank_transfers ADD COLUMN IF NOT EXISTS refund_requested_at timestamp`,

  `CREATE UNIQUE INDEX IF NOT EXISTS bank_transfers_public_reference_key
     ON bank_transfers (public_reference)
     WHERE public_reference IS NOT NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS bank_transfers_refund_txn_key
     ON bank_transfers (refund_transaction_id)
     WHERE refund_transaction_id IS NOT NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS transactions_bank_transfer_ref_key
     ON transactions (gateway_transaction_reference)
     WHERE type = 'bank_transfer' AND gateway_transaction_reference IS NOT NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS uniq_transfer_refund_ref
     ON transactions (gateway_transaction_reference)
     WHERE gateway_transaction_reference LIKE 'XFER-REFUND-%'`,

  `ALTER TABLE bank_transfers DROP CONSTRAINT IF EXISTS bank_transfers_public_reference_shape`,
  `ALTER TABLE bank_transfers ADD CONSTRAINT bank_transfers_public_reference_shape
     CHECK (public_reference IS NULL OR public_reference ~ '^PP[0-9A-HJKMNP-TV-Z]{12}$') NOT VALID`,
];

async function backfillPublicReferences(): Promise<number> {
  const rows: any = await db.execute(
    sql`SELECT id FROM bank_transfers WHERE public_reference IS NULL ORDER BY id`,
  );
  const ids: Array<{ id: number }> = rows.rows ?? rows ?? [];
  let filled = 0;

  for (const row of ids) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await db.execute(sql`
          UPDATE bank_transfers SET public_reference = ${generatePublicReference()}
          WHERE id = ${row.id} AND public_reference IS NULL
        `);
        filled += 1;
        break;
      } catch (e: any) {
        if (attempt === 4) throw e;
      }
    }
  }
  return filled;
}

export async function runTransferReferenceMigration(): Promise<void> {
  for (const statement of TRANSFER_REFERENCE_DDL) {
    await db.execute(sql.raw(statement));
  }
  const filled = await backfillPublicReferences();
  console.log(
    `[Migrate] transfer references ready${filled > 0 ? ` — backfilled ${filled} public reference(s)` : ""}`,
  );
}
