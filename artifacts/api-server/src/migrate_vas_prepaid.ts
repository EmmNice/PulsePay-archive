/**
 * The VTpass prepaid float: authoritative balance snapshots.
 * ═════════════════════════════════════════════════════════════════════════════
 * Idempotent, and registered NON-FATALLY in app.ts alongside the other findings tables. This holds
 * observations ABOUT money, not money.
 *
 * ## Why the balance has to be persisted at all
 *
 * VTpass is prepaid, and `vtpass.walletBalance()` is the ONLY call in this entire codebase that asks
 * a provider what OUR balance is. Until now its answer was used for one readiness warning and thrown
 * away — so the single authoritative figure in the whole VAS pipeline existed for the duration of one
 * HTTP response and was never comparable against anything.
 *
 * A reconciliation needs two observations to say anything. One snapshot tells you the balance; two
 * tell you the movement, and movement is what can be checked against our own recorded drawdown. So
 * every snapshot is kept, with the time it was taken.
 *
 * ## What is deliberately NOT stored here
 *
 * A derived or inferred balance. Every row is a figure VTpass returned, and `source` records which
 * call produced it. Nothing in this table is computed by us, because the moment a reconciliation
 * anchor is partly our own arithmetic it stops being an independent check.
 *
 * There is also no top-up table. Topping up the VTpass float is a bank transfer somebody makes by
 * hand and nothing in the system records it — which is exactly why the reconciliation reports an
 * unexplained delta rather than balancing the account. Inventing top-up entries to make the figures
 * agree would defeat the purpose.
 */
import { sql } from "drizzle-orm";

import { db } from "./db";

export const VAS_PREPAID_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS vas_provider_balance_snapshot (
     id           serial PRIMARY KEY,
     provider     text NOT NULL,
     balance_minor bigint NOT NULL,
     source       text NOT NULL,
     taken_at     timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS vas_provider_balance_snapshot_idx
     ON vas_provider_balance_snapshot (provider, taken_at DESC)`,
];

export async function runVasPrepaidMigration(): Promise<void> {
  for (const statement of VAS_PREPAID_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] VAS provider balance snapshot table ready");
}

/**
 * Record a balance the provider reported. Returns false if it could not be stored.
 *
 * Never throws: a missing snapshot degrades the reconciliation to "no anchor available", which it
 * reports honestly, and that is strictly better than failing whatever called this.
 */
export async function recordProviderBalance(args: {
  provider: string;
  balanceMinor: number;
  source: string;
}): Promise<boolean> {
  if (!Number.isFinite(args.balanceMinor)) return false;
  try {
    await db.execute(sql`
      INSERT INTO vas_provider_balance_snapshot (provider, balance_minor, source)
      VALUES (${args.provider}, ${Math.round(args.balanceMinor)}::bigint, ${args.source})
    `);
    return true;
  } catch (e: any) {
    console.error(`[VasPrepaid] could not record ${args.provider} balance: ${e?.message}`);
    return false;
  }
}
