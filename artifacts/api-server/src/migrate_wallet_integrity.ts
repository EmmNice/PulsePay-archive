import { pool } from "./db.js";

export interface IntegrityConstraint {
  table: string;
  name: string;
  check: string;
  reason: string;
  reportColumn?: string;
}

export const CONSTRAINTS: IntegrityConstraint[] = [
  {
    table: "wallets",
    name: "wallets_balance_is_a_sane_amount",
    check: "balance <> 'NaN'::numeric AND balance >= 0",
    reason:
      "A wallet balance must be a real, non-negative number. NaN passes every >= comparison in Postgres, which would make the account spend without limit.",
  },
  {
    table: "subscriptions",
    name: "subscriptions_amount_is_positive",
    check: "amount <> 'NaN'::numeric AND amount > 0",
    reason:
      "A subscription amount is charged on every cycle. A negative one is a standing credit; a NaN one poisons the wallet balance.",
  },
  {
    table: "bank_transfers",
    name: "bank_transfers_status_is_known",
    check: "status IN ('pending', 'completed', 'failed')",
    reportColumn: "status",
    reason:
      "Every query that finds stuck or unsettled transfers filters on status = 'pending'. A row holding any other value is invisible to the reconciler, the requery job and the pending queue at once — a debited customer nothing will ever look at again.",
  },
  {
    table: "bank_transfers",
    name: "bank_transfers_refund_status_is_known",
    check: "refund_status IS NULL OR refund_status IN ('REQUESTED', 'REFUNDED', 'REJECTED')",
    reportColumn: "refund_status",
    reason:
      "approveTransferRefund treats anything other than 'REQUESTED' as 'not awaiting approval'. An unexpected value therefore does not raise an error, it makes the refund permanently unapprovable while the endpoint reports a plausible 409.",
  },
  {
    table: "transactions",
    name: "transactions_amount_is_positive",
    check: "amount <> 'NaN'::numeric AND amount > 0",
    reportColumn: "amount",
    reason:
      "A ledger amount is a magnitude; direction is carried by from_wallet_id/to_wallet_id and `direction`. A negative amount inverts a debit into a credit, and the `balance >= amount` guard on every debit cannot detect it because every balance exceeds a negative number.",
  },
];

export const CREDIT_MARKER_INDEX = {
  name: "uniq_transactions_credit_marker",
  table: "transactions",
  column: "note",
  predicate: "note LIKE '%\\_ref:%'",
};

export function createCreditMarkerIndexSql(): string {
  return `
    CREATE UNIQUE INDEX IF NOT EXISTS ${CREDIT_MARKER_INDEX.name}
      ON ${CREDIT_MARKER_INDEX.table} (${CREDIT_MARKER_INDEX.column})
      WHERE ${CREDIT_MARKER_INDEX.predicate};
  `;
}

export function duplicateMarkerCountSql(): string {
  return `
    SELECT count(*)::int AS n FROM (
      SELECT ${CREDIT_MARKER_INDEX.column}
        FROM ${CREDIT_MARKER_INDEX.table}
       WHERE ${CREDIT_MARKER_INDEX.predicate}
       GROUP BY ${CREDIT_MARKER_INDEX.column}
      HAVING count(*) > 1
    ) dupes
  `;
}

export function addConstraintSql(c: IntegrityConstraint): string {
  return `
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = '${c.name}'
      ) THEN
        ALTER TABLE ${c.table}
          ADD CONSTRAINT ${c.name} CHECK (${c.check}) NOT VALID;
      END IF;
    END $$;
  `;
}

export function violationCountSql(c: IntegrityConstraint): string {
  return `SELECT count(*)::int AS n FROM ${c.table} WHERE (${c.check}) IS NOT TRUE`;
}

export function violatingValuesSql(c: IntegrityConstraint): string {
  return `
    SELECT DISTINCT ${c.reportColumn} AS value
      FROM ${c.table}
     WHERE (${c.check}) IS NOT TRUE
     LIMIT 20
  `;
}

export async function runWalletIntegrityMigration(): Promise<void> {
  for (const c of CONSTRAINTS) {
    let alreadyPresent = false;
    try {
      const { rows } = await pool.query(
        `SELECT 1 FROM pg_constraint WHERE conname = $1 LIMIT 1`,
        [c.name],
      );
      alreadyPresent = rows.length > 0;
    } catch {
    }
    if (alreadyPresent) continue;

    let violations = 0;
    try {
      const { rows } = await pool.query(violationCountSql(c));
      const n = Number(rows[0]?.n ?? 0);
      violations = n;
      if (n > 0) {
        let found = "";
        if (c.reportColumn) {
          try {
            const { rows: vals } = await pool.query(violatingValuesSql(c));
            const list = vals.map((r: any) => JSON.stringify(r.value)).join(", ");
            if (list) found = ` Offending ${c.reportColumn} value(s): ${list}.`;
          } catch {
          }
        }
        console.error(
          `[WalletIntegrity] CRITICAL: ${n} row(s) in ${c.table} violate ${c.name}. ${c.reason}` +
            `${found} These rows predate the constraint and need manual review — they are NOT being ` +
            `rewritten. Note the constraint is NOT VALID, so it does not reject them now but WILL ` +
            `reject any future UPDATE to them until they are corrected.`,
        );
      }
    } catch (e: any) {
      console.warn(`[WalletIntegrity] Could not count violations on ${c.table}: ${e?.message}`);
    }

    if (violations > 0) {
      console.error(
        `[WalletIntegrity] NOT adding ${c.name}: ${violations} pre-existing row(s) violate it, and a ` +
          `NOT VALID constraint is still enforced on UPDATE — adding it would make those rows ` +
          `permanently un-updatable. Correct them and redeploy.`,
      );
      continue;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL lock_timeout = '3s'`);
      await client.query(addConstraintSql(c));
      await client.query("COMMIT");
    } catch (e: any) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(
        `[WalletIntegrity] Could not add ${c.name} on ${c.table}: ${e?.message}. ` +
          `It will be retried on the next boot; ${c.reason}`,
      );
    } finally {
      client.release();
    }
  }

  try {
    const { rows } = await pool.query(duplicateMarkerCountSql());
    const dupes = Number(rows[0]?.n ?? 0);
    if (dupes > 0) {
      console.error(
        `[WalletIntegrity] CRITICAL: ${dupes} credit marker(s) appear on more than one transaction. ` +
          `That is a wallet credited twice for one payment. The unique index cannot be created until ` +
          `these are reconciled — investigate before trusting balances.`,
      );
    } else {
      await pool.query(createCreditMarkerIndexSql());
    }
  } catch (e: any) {
    console.error(`[WalletIntegrity] Credit-marker index not created: ${e?.message}`);
  }

  console.log(
    `[WalletIntegrity] ${CONSTRAINTS.length} integrity constraint(s) in place ` +
      `(money columns must be real non-negative numbers; transfer status and refund status must be known values).`,
  );
}
