/**
 * PHASE 2, STAGE 1 — a customer balance cannot change without a matching journal entry.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * See `docs/ledger-phase-2-authoritative-plan.md`. This is the first stage, and the only one
 * implemented: it changes no authority. `wallets.balance` still authorises spending. What this adds
 * is the guarantee the later stages rest on.
 *
 * ## What it replaces
 *
 * The claim "every balance change writes a journal entry" is currently a property of 21 call sites.
 * It is true — verified by enumeration on 2026-09-15, 13 debits and 8 credits, every one writing a
 * `transactions` row inside the same transaction as the balance change — and it is one new call site
 * away from being false. An enumeration is refutable by a 22nd site written by somebody who has not
 * read this file.
 *
 * A constraint is not. After this, a transaction that moves `wallets.balance` and does not move the
 * journal with it is refused by the database, whatever code wrote it.
 *
 * ## Why the check is absolute, not a delta
 *
 * The obvious formulation — "the journal moved by the same amount the balance moved" — needs the
 * delta, and the delta is not reliably available. A `DEFERRABLE INITIALLY DEFERRED` constraint
 * trigger fires once per statement that touched the row, so a transaction that updates one wallet
 * twice queues two firings whose `NEW` values are both intermediate. `vault/settle.ts` does exactly
 * that: it credits the matured gross at line 154 and debits the break penalty at line 195, on the
 * same wallet, in one transaction.
 *
 * So the check is on the FINAL state instead: at COMMIT, the journal's derived position for the
 * wallet must equal the wallet's stored balance. That is idempotent under any number of firings, and
 * it is a strictly stronger statement than the delta version.
 *
 * `NEW.id` is used only as the key. The balance is RE-READ inside the trigger, because `NEW.balance`
 * is the value as at that statement and may be two updates stale by the time COMMIT arrives — which
 * would report a violation against a wallet that is perfectly consistent.
 *
 * ## Why it compares against the cache
 *
 * `ledger_account_balances` is maintained by `ledger_post_pair` inside the same transaction as the
 * entries, so reading it is exactly as binding as re-summing `ledger_entries` and is one indexed row
 * rather than a scan of the wallet's whole history. The cache's own agreement with the entries is
 * checked separately and continuously by `cacheDisagreements` in `ledgerVerify`, which is the right
 * place for it — a hot-path constraint must not be O(history).
 *
 * ## REPORT before ENFORCE
 *
 * Installed in REPORT mode, and the DDL above still DEFAULTS to it, which is correct for any fresh
 * deployment: a violation is recorded and alarmed, and the transaction commits.
 *
 * That was never timidity, it was the sequencing the plan requires. In ENFORCE mode this constraint
 * converts "the journal is behind" from a reporting gap into a REFUSED CUSTOMER PAYMENT. That is the
 * point of it, and it is also exactly why it must not be switched on against live traffic that has
 * never been observed under it. Every path was read and every one writes snapshots, so no skip
 * should be reachable — but "should" is what the enumeration already said.
 *
 * Flip with:
 *   UPDATE ledger_authority_config SET mode = 'ENFORCE';
 *
 * and back the same way — one statement, no deploy, visible to every instance at once. Both modes
 * are tested. If a legitimate payment is ever refused by this constraint, reverting to REPORT is the
 * immediate mitigation and the violation row is the diagnosis.
 *
 * ## The window so far, and one thing now proven that was not
 *
 * Production is in REPORT mode. It was briefly switched to ENFORCE on 2026-09-16 and switched back
 * within two minutes, and the reason is worth recording because the temptation will recur.
 *
 * The evidence looked good. Between 2026-09-15 10:03 UTC and that moment, 17 real wallet movements
 * passed under the constraint across 7 transaction types in both directions — 9 debits and 8 credits,
 * covering bill debits, their refunds, card funding, a card withdrawal and three reversals — with
 * `ledger_authority_violation` recording nothing and no wallet's stored balance disagreeing with its
 * journal.
 *
 * It is not the bar. `docs/ledger-phase-2-authoritative-plan.md` sets the exit criterion as "14 days
 * and at least one debit through each of the 13 paths, whichever is later", and states that both
 * numbers were fixed in advance "so the bar cannot be moved afterwards". 28 hours and 7 of the 19
 * transaction types this system has ever written is not that, and the 12 untraversed types — the vault
 * paths, bank transfers, cable, the card fee and its refund, subscriptions, plain credits — are
 * recorded here as NOT PROVEN, which is what the plan asks for instead of an assumption.
 *
 * There is also a reason the instrument has to stay in REPORT: the observation window measures WITH
 * this constraint. Under ENFORCE a path that skips the journal is refused rather than recorded, which
 * is safer for the money and is no longer the measurement the plan specified.
 *
 * What the excursion did establish, and the plan did not previously have, is that enforcement WORKS on
 * the production database rather than only in tests. A balance moved with no matching journal entry is
 * refused, with both figures named:
 *
 *     ERROR: wallet 9 balance 776250 kobo does not match its journal position 776150 kobo
 *            — a balance cannot change without a matching journal entry
 *
 * Checked by behaviour rather than by reading the config table, because a config row is not a
 * constraint. The probe forced the deferred check to statement time deliberately: left to fire at
 * COMMIT, a non-working enforcement would have committed ₦1 of fabricated money instead of failing
 * safely. Nothing was committed, no wallet changed, and the book still nets to zero.
 */
import { sql } from "drizzle-orm";

import { db } from "./db";

export const LEDGER_AUTHORITY_DDL: readonly string[] = [
  /*
   * One row, one setting. A table rather than a GUC because it must survive a reconnect and be
   * visible to every instance at once — a `SET` would be per-session, so half the replicas would be
   * enforcing and half reporting, which is the worst of both.
   */
  `CREATE TABLE IF NOT EXISTS ledger_authority_config (
     only_row  boolean PRIMARY KEY DEFAULT true CHECK (only_row),
     mode      text NOT NULL DEFAULT 'REPORT' CHECK (mode IN ('REPORT','ENFORCE')),
     changed_at timestamptz NOT NULL DEFAULT now()
   )`,
  `INSERT INTO ledger_authority_config (only_row, mode) VALUES (true, 'REPORT')
     ON CONFLICT (only_row) DO NOTHING`,

  /*
   * A balance that moved without the journal moving with it.
   *
   * Keyed on the wallet so a persistent disagreement is one row that is refreshed, not one row per
   * COMMIT — the same reasoning as the drift tables. `first_seen_at` is preserved because the age of
   * a discrepancy is part of how serious it is.
   */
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

  /*
   * DEFERRABLE INITIALLY DEFERRED, so it fires at COMMIT.
   *
   * That is not an optimisation, it is the only correct timing. The journal is posted by an
   * AFTER INSERT trigger on `transactions`, and several paths update the balance BEFORE inserting
   * their ledger row — `storage.debitWallet` does. An immediate check would see the balance moved
   * and the journal not yet moved, and refuse every debit in the system.
   */
  /*
   * ── THE AUTHORITATIVE BALANCE CALCULATION ─────────────────────────────────────
   *
   * The middle box of the target state:
   *
   *     immutable journal → authoritative balance calculation/verification → spend authorization
   *
   * Two functions, deliberately, because they answer different questions and one of them must not
   * be used for the other's purpose.
   *
   * `ledger_wallet_balance_minor` is the MAINTAINED position: one indexed row from
   * ledger_account_balances, written by ledger_post_pair inside the same transaction as the entries.
   * O(1). This is what stage 3 will authorize against, and it has to be O(1) — an authorization that
   * scanned a customer's whole history would get slower for every transaction they ever made.
   *
   * `ledger_wallet_balance_recomputed_minor` is GROUND TRUTH: rebuilt by summing the immutable
   * entries. O(history), never on a money path. It exists so the maintained position can be checked
   * against the entries that produced it, per wallet, on demand — which is the only way to know the
   * fast path is telling the truth.
   *
   * Both are STABLE and read-only. Neither authorises anything yet; nothing calls them on a money
   * path. They are the calculation the flip switches TO, built and provable now so that stage 3 is a
   * change of authority rather than a change of authority plus new arithmetic.
   *
   * Sign convention: liability:wallet:N is a LIABILITY, so a CREDIT increases what we owe the
   * customer and therefore increases their balance. That matches ledger_post_pair's own handling via
   * normal_side, and the two are asserted to agree.
   */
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

/**
 * The journal's balance for one wallet, both ways, plus whether they agree.
 *
 * `cachedMinor` is the O(1) maintained position — what stage 3 will authorise against.
 * `recomputedMinor` is rebuilt from the immutable entries and is ground truth.
 *
 * A disagreement means the maintained position drifted from the entries that produced it. That is a
 * `CACHE_DRIFT` finding at the fleet level (`cacheDisagreements` in ledgerVerify checks every
 * account); this is the per-wallet form, for investigating one customer.
 *
 * Read-only, and not called on any money path.
 */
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

/** The current mode, for diagnostics and for the sweep's reporting. */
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
