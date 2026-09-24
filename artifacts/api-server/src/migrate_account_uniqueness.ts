import { pool } from "./db.js";
import { logSecurityEvent } from "./securityTelemetry.js";

export const ACTIVE_ACCOUNT_NUMBER_INDEX = "virtual_accounts_active_account_number_idx";
export const ACTIVE_USER_INDEX = "virtual_accounts_active_user_idx";

export interface UniquenessQueryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface DuplicateAccountNumber {
  accountNumber: string;
  activeRows: number;
  userCount: number;
  currentProviderRows: number;
}

export interface DuplicateUser {
  userId: string;
  activeRows: number;
  currentProviderRows: number;
}

export interface AccountUniquenessResult {
  before: { numbers: DuplicateAccountNumber[]; users: DuplicateUser[] };
  retired: { sharedNumber: number; supersededByCurrentProvider: number; olderLegacyRow: number };
  after: { numbers: DuplicateAccountNumber[]; users: DuplicateUser[] };
  enforced: { accountNumber: boolean; user: boolean };
}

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
  return rows.map((r) => ({
    accountNumber: r.account_number,
    activeRows: Number(r.active_rows),
    userCount: Number(r.user_count),
    currentProviderRows: Number(r.current_provider_rows),
  }));
}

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

async function indexExists(q: UniquenessQueryable, name: string): Promise<boolean> {
  const { rows } = await q.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'virtual_accounts' AND indexname = $1;`,
    [name],
  );
  return rows.length > 0;
}

export async function enforceAccountUniqueness(
  q: UniquenessQueryable,
): Promise<AccountUniquenessResult> {
  const before = {
    numbers: await findDuplicateNumbers(q),
    users: await findDuplicateUsers(q),
  };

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
