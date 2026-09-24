import { sql } from "drizzle-orm";

import { db } from "./db";

export const LEDGER_AUTHORITY_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ledger_authority_config (
     only_row  boolean PRIMARY KEY DEFAULT true CHECK (only_row),
     mode      text NOT NULL DEFAULT 'REPORT' CHECK (mode IN ('REPORT','ENFORCE')),
     changed_at timestamptz NOT NULL DEFAULT now()
   )`,
  `INSERT INTO ledger_authority_config (only_row, mode) VALUES (true, 'REPORT')
     ON CONFLICT (only_row) DO NOTHING`,

  `CREATE TABLE IF NOT EXISTS ledger_authority_violation (
     wallet_id       integer PRIMARY KEY,
     stored_minor    bigint NOT NULL,
     derived_minor   bigint NOT NULL,
     difference_minor bigint NOT NULL,
     mode            text NOT NULL,
     occurrences     integer NOT NULL DEFAULT 1,
     first_seen_at   timestamptz NOT NULL DEFAULT now(),
     last_seen_at    timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS ledger_authority_violation_seen_idx
     ON ledger_authority_violation (last_seen_at DESC)`,

  `
  CREATE OR REPLACE FUNCTION ledger_assert_wallet_projection() RETURNS trigger AS $$
  DECLARE
    v_mode     text;
    v_currency text;
    v_stored   bigint;
    v_derived  bigint;
  BEGIN
    /*
     * Re-read rather than trust NEW. NEW.balance is the value as at the statement that queued this
     * firing, and a transaction may update one wallet more than once — vault/settle.ts credits a
     * matured deposit and then debits a break penalty on the same wallet. Comparing an intermediate
     * balance against the final journal position would report a violation on a consistent wallet.
     */
    SELECT ROUND(w.balance * 100)::bigint, w.currency
      INTO v_stored, v_currency
      FROM wallets w
     WHERE w.id = NEW.id;

    -- Deleted later in the same transaction: nothing to check.
    IF v_stored IS NULL THEN RETURN NULL; END IF;

    /*
     * The journal is NGN-only. A non-NGN wallet has no liability:wallet:N position to compare
     * against, so checking it would refuse every foreign-currency movement. walletDisagreements
     * in ledgerVerify scopes itself the same way.
     */
    IF v_currency IS DISTINCT FROM 'NGN' THEN RETURN NULL; END IF;

    SELECT COALESCE(b.balance_minor, 0)::bigint INTO v_derived
      FROM ledger_accounts a
      LEFT JOIN ledger_account_balances b ON b.account_id = a.id
     WHERE a.code = 'liability:wallet:' || NEW.id::text;

    v_derived := COALESCE(v_derived, 0);

    IF v_stored = v_derived THEN
      -- Consistent. Clear any historical violation for this wallet: it has been reconciled.
      DELETE FROM ledger_authority_violation WHERE wallet_id = NEW.id;
      RETURN NULL;
    END IF;

    /*
     * Wrapped for the same reason ledger_assert_not_negative wraps its lookup: a missing config
     * table must read as REPORT rather than propagate. Without this, dropping the table turns every
     * balance change into an error — failing money paths because a SETTINGS row is absent, which is
     * the opposite of what a safety default should do.
     */
    BEGIN
      SELECT mode INTO v_mode FROM ledger_authority_config WHERE only_row;
    EXCEPTION WHEN undefined_table THEN
      v_mode := 'REPORT';
    END;
    v_mode := COALESCE(v_mode, 'REPORT');

    IF v_mode = 'ENFORCE' THEN
      RAISE EXCEPTION
        'wallet % balance % kobo does not match its journal position % kobo — a balance cannot change without a matching journal entry',
        NEW.id, v_stored, v_derived
        USING ERRCODE = 'check_violation';
    END IF;

    /*
     * REPORT mode. Recorded, not raised — and deliberately recorded in a way that cannot itself fail
     * the caller's transaction, because in REPORT mode this constraint must be observationally
     * invisible to a money path.
     */
    INSERT INTO ledger_authority_violation
      (wallet_id, stored_minor, derived_minor, difference_minor, mode, occurrences, first_seen_at, last_seen_at)
    VALUES (NEW.id, v_stored, v_derived, v_stored - v_derived, v_mode, 1, now(), now())
    ON CONFLICT (wallet_id) DO UPDATE
      SET stored_minor = EXCLUDED.stored_minor,
          derived_minor = EXCLUDED.derived_minor,
          difference_minor = EXCLUDED.difference_minor,
          mode = EXCLUDED.mode,
          occurrences = ledger_authority_violation.occurrences + 1,
          last_seen_at = now();

    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql`,

  `
  CREATE OR REPLACE FUNCTION ledger_wallet_balance_minor(p_wallet_id integer)
  RETURNS bigint AS $$
    SELECT COALESCE((
      SELECT b.balance_minor
        FROM ledger_accounts a
        JOIN ledger_account_balances b ON b.account_id = a.id
       WHERE a.code = 'liability:wallet:' || p_wallet_id::text
    ), 0)::bigint
  $$ LANGUAGE sql STABLE`,

  `
  CREATE OR REPLACE FUNCTION ledger_wallet_balance_recomputed_minor(p_wallet_id integer)
  RETURNS bigint AS $$
    SELECT COALESCE(SUM(
             CASE WHEN e.direction = 'CREDIT' THEN e.amount_minor ELSE -e.amount_minor END
           ), 0)::bigint
      FROM ledger_entries e
      JOIN ledger_accounts a ON a.id = e.account_id
     WHERE a.code = 'liability:wallet:' || p_wallet_id::text
  $$ LANGUAGE sql STABLE`,

  `DROP TRIGGER IF EXISTS wallets_match_journal ON wallets`,
  `CREATE CONSTRAINT TRIGGER wallets_match_journal
     AFTER INSERT OR UPDATE ON wallets
     DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION ledger_assert_wallet_projection()`,
];

export async function journalWalletBalance(walletId: number): Promise<{
  walletId: number;
  cachedMinor: number;
  recomputedMinor: number;
  agrees: boolean;
}> {
  const result: any = await db.execute(sql`
    SELECT ledger_wallet_balance_minor(${walletId}) AS cached,
           ledger_wallet_balance_recomputed_minor(${walletId}) AS recomputed
  `);
  const rows = (result?.rows ?? result) as Array<{ cached: string; recomputed: string }>;
  const cachedMinor = Number(rows?.[0]?.cached ?? 0);
  const recomputedMinor = Number(rows?.[0]?.recomputed ?? 0);
  return { walletId, cachedMinor, recomputedMinor, agrees: cachedMinor === recomputedMinor };
}

export async function ledgerAuthorityMode(): Promise<"REPORT" | "ENFORCE" | "UNKNOWN"> {
  try {
    const result: any = await db.execute(
      sql`SELECT mode FROM ledger_authority_config WHERE only_row`,
    );
    const rows = (result?.rows ?? result) as Array<{ mode: string }>;
    const mode = rows?.[0]?.mode;
    return mode === "ENFORCE" ? "ENFORCE" : mode === "REPORT" ? "REPORT" : "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

export async function runLedgerAuthorityMigration(): Promise<void> {
  for (const statement of LEDGER_AUTHORITY_DDL) {
    await db.execute(sql.raw(statement));
  }
  const mode = await ledgerAuthorityMode();
  console.log(
    `[Migrate] ledger balance-authority constraint ready in ${mode} mode ` +
      `(a balance change with no matching journal entry is ${mode === "ENFORCE" ? "REFUSED" : "recorded and alarmed"})`,
  );
}
