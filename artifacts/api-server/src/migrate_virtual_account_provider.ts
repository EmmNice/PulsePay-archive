/**
 * Make the virtual-account provider explicit, and stop two customers sharing a NUBAN.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `virtual_accounts` had no provider column. A customer who had migrated to 9PSB was
 * still shown a Wema Bank NUBAN left behind by the retired Monnify integration, and
 * two different customers were shown the SAME account number.
 *
 * Monnify issued *collection* accounts — shared across customers by design, with the
 * payer identified by a transaction reference rather than by the account number. So a
 * leftover row is not merely stale: it is not addressable to one person at all, and
 * money sent to it reaches an account this platform no longer collects from.
 *
 * With no provider column, the only way to tell a 9PSB row from a Monnify row was to
 * regex `bank_name` — a provider-supplied display field, decorated per environment
 * ("Wema Bank (Dev)"), which several code paths also defaulted to `?? "9PSB"`. That
 * default could stamp the approved provider's name onto a record the approved
 * provider never opened.
 *
 * WHY IT MUST RUN BEFORE `drizzle-kit push`
 * ─────────────────────────────────────────────────────────────────────────────
 * The model declares `provider NOT NULL DEFAULT 'legacy'`. Push would happily add
 * that column and fill every existing row with `'legacy'` — including the real 9PSB
 * accounts, which would then stop being served and would look to every customer like
 * their account had vanished. So the column is added and BACKFILLED here first, with
 * evidence, and push then sees a matching column and does nothing.
 *
 * WHAT IT DOES NOT DO
 * ─────────────────────────────────────────────────────────────────────────────
 * It deletes nothing. Legacy rows are financial records: they are what a customer was
 * shown and where money may have been sent, so they are needed for reconciliation,
 * dispute handling and audit. They are labelled, not removed. Retiring them from
 * active use is a separate, reviewable step —
 * `scripts/audit-virtual-accounts.ts --deactivate`.
 *
 * Every step is idempotent and safe on a fresh database, a partially-migrated one, or
 * an already-migrated one.
 */
import { pool } from "./db.js";

/**
 * The ordered SQL this migration applies.
 *
 * Exported separately from the runner so the exact statements can be executed against
 * a throwaway Postgres in tests without needing the app's pool.
 */
export function virtualAccountProviderCommands(): string[] {
  return [
    // ── 1. Add the column, nullable for now ────────────────────────────────────
    `ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS provider text;`,

    /*
     * ── 2. Backfill, most reliable evidence first ─────────────────────────────
     *
     * `contract_code` is a Monnify-only concept. 9PSB has no such field and our
     * provisioning writes NULL, so a non-null value is positive proof of a legacy
     * row. This is stronger evidence than any bank-name string and is checked first.
     */
    `
    UPDATE virtual_accounts
       SET provider = 'legacy'
     WHERE provider IS NULL
       AND contract_code IS NOT NULL;
    `,

    /*
     * A multi-element `all_accounts` array is also Monnify-shaped: it existed to hold
     * the several collection banks one reference could be funded through. 9PSB
     * returns exactly one wallet, so anything with a second element predates it.
     *
     * Matched with a JSON-array-length test rather than a LIKE on the text, so a
     * single account whose *name* happens to contain a comma is not misread.
     */
    `
    UPDATE virtual_accounts
       SET provider = 'legacy'
     WHERE provider IS NULL
       AND all_accounts IS NOT NULL
       AND all_accounts <> ''
       AND (
         CASE
           WHEN jsonb_typeof(all_accounts::jsonb) = 'array'
             THEN jsonb_array_length(all_accounts::jsonb) > 1
           ELSE false
         END
       );
    `,

    /*
     * Then the bank name. Deliberately an ALLOWLIST — a row is only called 9PSB when
     * it positively says so. Everything else becomes 'legacy'.
     *
     * The inverse (denylist Wema, keep the rest) is what the application used to do
     * and it fails open: any provider name nobody thought to list would be treated as
     * approved. Naming the one provider we accept fails closed instead, and closed
     * means "the customer is offered a real account", which is recoverable.
     *
     * `(dev)` / `[staging]` decorations are tolerated because the match is a substring
     * test, not equality.
     */
    `
    UPDATE virtual_accounts
       SET provider = 'psb'
     WHERE provider IS NULL
       AND (
            lower(bank_name) LIKE '%9psb%'
         OR lower(bank_name) LIKE '%9 psb%'
         OR lower(bank_name) LIKE '%9 payment service%'
         OR lower(bank_name) LIKE '%9payment service%'
         OR bank_code = '120001'
       );
    `,

    // Anything still unlabelled predates 9PSB or cannot be evidenced. Fail closed.
    `
    UPDATE virtual_accounts
       SET provider = 'legacy'
     WHERE provider IS NULL;
    `,

    // ── 3. Lock it down ───────────────────────────────────────────────────────
    `ALTER TABLE virtual_accounts ALTER COLUMN provider SET DEFAULT 'legacy';`,
    `ALTER TABLE virtual_accounts ALTER COLUMN provider SET NOT NULL;`,

    /*
     * ── 4. One active NUBAN, one row ──────────────────────────────────────────
     *
     * `account_number` had no constraint of any kind, which is why two live customers
     * could hold one number. Partial on `is_active` so retired rows — kept as
     * evidence — may still duplicate a number that has since been reissued.
     *
     * CREATE UNIQUE INDEX will FAIL if duplicates are currently active, and that
     * failure is correct: it means real customers share a number right now and a human
     * has to decide who keeps it. `scripts/audit-virtual-accounts.ts` reports them and
     * `--deactivate` retires the safe ones. The migration below therefore tolerates
     * this one failure and shouts, rather than blocking the whole boot sequence.
     */
    `
    DO $$
    BEGIN
      BEGIN
        CREATE UNIQUE INDEX IF NOT EXISTS virtual_accounts_active_account_number_idx
          ON virtual_accounts (account_number)
          WHERE is_active;
        RAISE NOTICE 'virtual_accounts: unique active account_number index present';
      EXCEPTION WHEN unique_violation THEN
        RAISE WARNING 'virtual_accounts: CANNOT create unique index — two or more ACTIVE rows share an account_number. Run scripts/audit-virtual-accounts.ts to list them, then --deactivate the stale ones. Attribution is already refusing ambiguous numbers, so money is being held rather than misdirected.';
      END;
    END $$;
    `,
  ];
}

export async function runVirtualAccountProviderMigration(): Promise<void> {
  for (const sql of virtualAccountProviderCommands()) {
    await pool.query(sql);
  }

  // Report the split so an operator can see, in the boot log, how many customers are
  // affected — without having to go and query for it.
  const { rows } = await pool.query<{ provider: string; active: string; total: string }>(`
    SELECT provider,
           COUNT(*) FILTER (WHERE is_active) AS active,
           COUNT(*)                          AS total
      FROM virtual_accounts
     GROUP BY provider
     ORDER BY provider;
  `);
  for (const r of rows) {
    console.log(
      `[Migration] virtual_accounts provider="${r.provider}": ${r.total} row(s), ${r.active} active`,
    );
  }
  const legacyActive = rows.find((r) => r.provider === "legacy")?.active ?? "0";
  if (Number(legacyActive) > 0) {
    console.warn(
      `[Migration] ${legacyActive} ACTIVE legacy-provider account(s) remain. These are no longer ` +
      "served to customers or used for attribution. Retire them with " +
      "scripts/audit-virtual-accounts.ts --deactivate once reconciled.",
    );
  }
}
