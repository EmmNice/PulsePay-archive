/**
 * Make PostgreSQL — not the application — the thing that guarantees one account
 * number belongs to one customer.
 *
 * WHY A SECOND MIGRATION
 * ─────────────────────────────────────────────────────────────────────────────
 * `migrate_virtual_account_provider.ts` labelled every row with the integration that
 * opened it and made a first attempt at the unique index. That attempt was allowed to
 * WARN and continue if duplicates were already active, which was the right call for
 * boot safety and the wrong outcome overall: on any database that already held the
 * duplicates — which is every database that had the defect — the constraint simply
 * never came into existence. The system was then relying entirely on application
 * checks, which is what the incident proved insufficient.
 *
 * A constraint that "usually gets created" is not an enforcement layer. So this pass
 * does the three things in the order that actually works:
 *
 *   1. AUDIT    — find every active duplicate, by NUBAN and by customer
 *   2. RESOLVE  — retire the ones that are provably safe to retire, with evidence
 *   3. ENFORCE  — create the indexes, then VERIFY they exist and alert if they do not
 *
 * Steps 1 and 3 are read-only and pure. Step 2 touches only rows belonging to a
 * RETIRED provider, and only ones that are blocking a constraint.
 *
 * WHAT IT WILL NOT DO
 * ─────────────────────────────────────────────────────────────────────────────
 * It deletes nothing, and it never resolves a conflict between two rows that both
 * belong to the CURRENT provider. Two live 9PSB rows sharing a NUBAN means two real
 * customers have a claim on one number and money has probably already moved against
 * it; a migration cannot know who should keep it. Those are reported, alerted on, and
 * left for a human with `pnpm accounts:audit`.
 *
 * It also does not abort the boot sequence. Refusing to start would turn a data
 * problem into a total outage, while the application-level guards
 * (`resolveAccountOwner` refusing ambiguous numbers, provisioning refusing to attach a
 * taken number) already hold money rather than misdirecting it. Instead an unenforced
 * constraint raises a CRITICAL security event, which pages a human, and
 * `pnpm verify:account-uniqueness` exits non-zero so it can gate a release.
 */
import { pool } from "./db.js";
import { logSecurityEvent } from "./securityTelemetry.js";

/** The two indexes that make uniqueness a database property. */
export const ACTIVE_ACCOUNT_NUMBER_INDEX = "virtual_accounts_active_account_number_idx";
export const ACTIVE_USER_INDEX = "virtual_accounts_active_user_idx";

/**
 * The minimum surface this migration needs from a connection.
 *
 * Declared structurally so the whole pass can be run against a throwaway Postgres in
 * tests — including the parts that alter data — without the app's pool. A migration
 * whose destructive step cannot be exercised in a test is a migration nobody has
 * actually seen run.
 */
export interface UniquenessQueryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface DuplicateAccountNumber {
  accountNumber: string;
  activeRows: number;
  /** Distinct customers holding it. >1 is the mis-attribution case. */
  userCount: number;
  /** How many of the active rows were opened by the CURRENT provider. */
  currentProviderRows: number;
}

export interface DuplicateUser {
  userId: string;
  activeRows: number;
  currentProviderRows: number;
}

export interface AccountUniquenessResult {
  /** Duplicates found before anything was changed. */
  before: { numbers: DuplicateAccountNumber[]; users: DuplicateUser[] };
  /** Rows retired by step 2, and why. */
  retired: { sharedNumber: number; supersededByCurrentProvider: number; olderLegacyRow: number };
  /** Duplicates STILL present after step 2. These need a human. */
  after: { numbers: DuplicateAccountNumber[]; users: DuplicateUser[] };
  /** Whether each index exists in the database now. This is the real answer. */
  enforced: { accountNumber: boolean; user: boolean };
}

/** Active NUBANs held by more than one row. */
async function findDuplicateNumbers(q: UniquenessQueryable): Promise<DuplicateAccountNumber[]> {
  const { rows } = await q.query<{
    account_number: string;
    active_rows: string | number;
    user_count: string | number;
    current_provider_rows: string | number;
  }>(`
    SELECT account_number,
           COUNT(*)                                        AS active_rows,
           COUNT(DISTINCT user_id)                         AS user_count,
           COUNT(*) FILTER (WHERE provider = 'psb')        AS current_provider_rows
      FROM virtual_accounts
     WHERE is_active
     GROUP BY account_number
    HAVING COUNT(*) > 1
     ORDER BY account_number;
  `);
  // COUNT is a bigint: node-postgres returns a string, PGlite a number. Coerced so
  // callers can compare numerically without knowing which driver they are on.
  return rows.map((r) => ({
    accountNumber: r.account_number,
    activeRows: Number(r.active_rows),
    userCount: Number(r.user_count),
    currentProviderRows: Number(r.current_provider_rows),
  }));
}

/** Customers holding more than one active account. */
async function findDuplicateUsers(q: UniquenessQueryable): Promise<DuplicateUser[]> {
  const { rows } = await q.query<{
    user_id: string;
    active_rows: string | number;
    current_provider_rows: string | number;
  }>(`
    SELECT user_id,
           COUNT(*)                                 AS active_rows,
           COUNT(*) FILTER (WHERE provider = 'psb') AS current_provider_rows
      FROM virtual_accounts
     WHERE is_active
     GROUP BY user_id
    HAVING COUNT(*) > 1
     ORDER BY user_id;
  `);
  return rows.map((r) => ({
    userId: r.user_id,
    activeRows: Number(r.active_rows),
    currentProviderRows: Number(r.current_provider_rows),
  }));
}

/** Does an index exist on virtual_accounts right now? */
async function indexExists(q: UniquenessQueryable, name: string): Promise<boolean> {
  const { rows } = await q.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'virtual_accounts' AND indexname = $1;`,
    [name],
  );
  return rows.length > 0;
}

/**
 * Audit → resolve → enforce → verify.
 *
 * Returns what it found and what it did, so the caller can log it and alert on it
 * rather than the migration deciding on its own how loud to be.
 */
export async function enforceAccountUniqueness(
  q: UniquenessQueryable,
): Promise<AccountUniquenessResult> {
  // ── 1. Audit, before touching anything ──────────────────────────────────────
  const before = {
    numbers: await findDuplicateNumbers(q),
    users: await findDuplicateUsers(q),
  };

  /*
   * ── 2. Resolve only what is provably safe ─────────────────────────────────
   *
   * Every statement below is restricted to `provider <> 'psb'` — rows opened by a
   * retired integration. Retiring one of those changes no behaviour: they are already
   * excluded from every read path by provider, are never used to attribute money, and
   * are never shown to a customer. What it does change is that the index can be
   * created, which is the whole point.
   *
   * They are deactivated, never deleted. A legacy row is a financial record: it is
   * what a customer was shown and where money may have been sent, so reconciliation,
   * dispute handling and audit all still need it.
   */

  /*
   * 2a. A retired-provider row sharing a live NUBAN with any other active row.
   *
   * Note this retires BOTH rows when two legacy rows share a number, and that is
   * correct rather than an oversight. The retired provider issued *collection*
   * accounts — one number, many payers, distinguished by a transaction reference — so
   * a shared number is not addressable to one person at all. Leaving either row active
   * would leave a number live that nobody can be said to own.
   */
  const sharedNumber = await q.query(`
    UPDATE virtual_accounts va
       SET is_active = false
     WHERE va.is_active
       AND va.provider <> 'psb'
       AND EXISTS (
         SELECT 1 FROM virtual_accounts o
          WHERE o.is_active
            AND o.account_number = va.account_number
            AND o.id <> va.id
       )
    RETURNING va.id;
  `);

  /*
   * 2b. A retired-provider row for a customer who ALSO has a current-provider account.
   *
   * This is the incident itself: the customer had been migrated to 9PSB and the old
   * row was still sitting there active, competing to be "their" account number.
   */
  const supersededByCurrentProvider = await q.query(`
    UPDATE virtual_accounts va
       SET is_active = false
     WHERE va.is_active
       AND va.provider <> 'psb'
       AND EXISTS (
         SELECT 1 FROM virtual_accounts o
          WHERE o.is_active
            AND o.user_id = va.user_id
            AND o.provider = 'psb'
            AND o.id <> va.id
       )
    RETURNING va.id;
  `);

  /*
   * 2c. A customer left holding several retired-provider rows and no current one.
   *
   * Keeps the most recent and retires the rest. Which one survives is immaterial —
   * none of them is served or used for attribution — so the tie-break is simply the
   * newest, i.e. the smallest possible change to what the record says.
   */
  const olderLegacyRow = await q.query(`
    UPDATE virtual_accounts
       SET is_active = false
     WHERE id IN (
       SELECT id FROM (
         SELECT id,
                row_number() OVER (
                  PARTITION BY user_id
                  ORDER BY created_at DESC NULLS LAST, id DESC
                ) AS rn
           FROM virtual_accounts
          WHERE is_active
            AND provider <> 'psb'
       ) ranked
       WHERE ranked.rn > 1
     )
    RETURNING id;
  `);

  /*
   * ── 3. Enforce ────────────────────────────────────────────────────────────
   *
   * Each index is attempted in its own DO block so that a failure on one does not
   * prevent the other. `unique_violation` is tolerated here and then caught by the
   * verification below — the point of step 4 is that a swallowed failure cannot pass
   * silently, which is exactly what went wrong the first time.
   */
  await q.query(`
    DO $$
    BEGIN
      BEGIN
        CREATE UNIQUE INDEX IF NOT EXISTS ${ACTIVE_ACCOUNT_NUMBER_INDEX}
          ON virtual_accounts (account_number)
          WHERE is_active;
      EXCEPTION WHEN unique_violation THEN
        RAISE WARNING 'virtual_accounts: two or more ACTIVE rows still share an account_number — unique index NOT created.';
      END;
    END $$;
  `);
  await q.query(`
    DO $$
    BEGIN
      BEGIN
        CREATE UNIQUE INDEX IF NOT EXISTS ${ACTIVE_USER_INDEX}
          ON virtual_accounts (user_id)
          WHERE is_active;
      EXCEPTION WHEN unique_violation THEN
        RAISE WARNING 'virtual_accounts: a customer still holds more than one ACTIVE account — unique index NOT created.';
      END;
    END $$;
  `);

  // ── 4. Verify. The database's own answer, not our assumption ────────────────
  return {
    before,
    retired: {
      sharedNumber: sharedNumber.rows.length,
      supersededByCurrentProvider: supersededByCurrentProvider.rows.length,
      olderLegacyRow: olderLegacyRow.rows.length,
    },
    after: {
      numbers: await findDuplicateNumbers(q),
      users: await findDuplicateUsers(q),
    },
    enforced: {
      accountNumber: await indexExists(q, ACTIVE_ACCOUNT_NUMBER_INDEX),
      user: await indexExists(q, ACTIVE_USER_INDEX),
    },
  };
}

/**
 * Human-readable summary of a run. Shared with `verify:account-uniqueness` so the
 * boot log and the release gate describe the same state in the same words.
 */
export function describeAccountUniqueness(r: AccountUniquenessResult): string[] {
  const lines: string[] = [];
  const retiredTotal =
    r.retired.sharedNumber + r.retired.supersededByCurrentProvider + r.retired.olderLegacyRow;

  if (r.before.numbers.length === 0 && r.before.users.length === 0) {
    lines.push("no active duplicates found");
  } else {
    lines.push(
      `${r.before.numbers.length} duplicated account number(s), ` +
        `${r.before.users.length} customer(s) with more than one active account`,
    );
  }
  if (retiredTotal > 0) {
    lines.push(
      `retired ${retiredTotal} retired-provider row(s): ` +
        `${r.retired.sharedNumber} sharing a live number, ` +
        `${r.retired.supersededByCurrentProvider} superseded by a 9PSB account, ` +
        `${r.retired.olderLegacyRow} older sibling(s)`,
    );
  }
  for (const d of r.after.numbers) {
    lines.push(
      `UNRESOLVED: account ${d.accountNumber} is held by ${d.activeRows} active row(s) ` +
        `across ${d.userCount} customer(s) (${d.currentProviderRows} from the current provider) ` +
        "— a human must decide who keeps it",
    );
  }
  for (const d of r.after.users) {
    lines.push(
      `UNRESOLVED: customer ${d.userId} holds ${d.activeRows} active account(s) ` +
        `(${d.currentProviderRows} from the current provider)`,
    );
  }
  lines.push(
    `enforced: ${ACTIVE_ACCOUNT_NUMBER_INDEX}=${r.enforced.accountNumber ? "yes" : "NO"}, ` +
      `${ACTIVE_USER_INDEX}=${r.enforced.user ? "yes" : "NO"}`,
  );
  return lines;
}

export async function runAccountUniquenessMigration(): Promise<void> {
  const result = await enforceAccountUniqueness(pool);

  for (const line of describeAccountUniqueness(result)) {
    console.log(`[Migration] account uniqueness: ${line}`);
  }

  const missing = [
    result.enforced.accountNumber ? null : ACTIVE_ACCOUNT_NUMBER_INDEX,
    result.enforced.user ? null : ACTIVE_USER_INDEX,
  ].filter((n): n is string => n !== null);

  if (missing.length === 0) return;

  /*
   * The constraint is not in place, and this is the loud failure the first attempt was
   * missing. `account_uniqueness_unenforced` is CRITICAL, so it emails the configured
   * administrator rather than only appearing in a boot log that nobody reads.
   *
   * Deliberately does not throw. The guards in `resolveAccountOwner` and
   * `provisionPsbWallet` mean money is held rather than misdirected while this is
   * outstanding, so refusing to boot would cost availability without buying safety.
   */
  console.error(
    `[Migration] ⛔ account-number uniqueness is NOT enforced by the database. ` +
      `Missing index(es): ${missing.join(", ")}. Run "pnpm accounts:audit" to list the ` +
      `conflicting rows and decide who keeps each number, then redeploy.`,
  );
  logSecurityEvent("account_uniqueness_unenforced", {
    severity: "critical",
    details:
      `Missing index(es): ${missing.join(", ")}. ` +
      describeAccountUniqueness(result).join(" | "),
    endpoint: "migration:account-uniqueness",
  });
}
