/**
 * The backfill labels existing accounts correctly, and fails closed when unsure.
 *
 * This migration is the hinge of the whole provider-isolation fix: every read path now
 * trusts `virtual_accounts.provider`, so if the backfill mislabels a row the guards
 * enforce the wrong answer very confidently. Two directions of wrongness, with very
 * different costs:
 *
 *  - a real 9PSB account labelled `legacy` → the customer's account number disappears
 *    from the app. Alarming, but recoverable and visible.
 *  - a Monnify/Wema account labelled `psb` → a retired provider's account is presented
 *    as the customer's funding account and can receive attribution. This is the original
 *    defect, reinstated by the fix meant to prevent it.
 *
 * So the backfill uses an ALLOWLIST — a row is only called `psb` when it positively
 * says so — and everything else becomes `legacy`. Run against real Postgres (PGlite)
 * because the logic is entirely SQL.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

/*
 * The migration module imports the app's `pool` at load time, and `db.ts` refuses to
 * load without a database configured. The connection is never opened here — only the
 * pure `virtualAccountProviderCommands()` is used, executed against PGlite.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { virtualAccountProviderCommands } = await import("../migrate_virtual_account_provider.js");

const client = new PGlite();

/** The table as it existed BEFORE this migration — no provider column. */
const PRE_MIGRATION_DDL = `
  DROP TABLE IF EXISTS virtual_accounts;
  CREATE TABLE virtual_accounts (
    id serial PRIMARY KEY,
    user_id varchar NOT NULL,
    account_reference text NOT NULL UNIQUE,
    account_name text NOT NULL,
    account_number text NOT NULL,
    bank_name text NOT NULL,
    bank_code text,
    all_accounts text,
    contract_code text,
    currency_code text DEFAULT 'NGN',
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamp DEFAULT now(),
    provider_tier text,
    provider_tier_checked_at timestamp,
    provider_upgrade_requested_tier text,
    provider_upgrade_requested_at timestamp
);
`;

async function runMigration() {
  for (const sql of virtualAccountProviderCommands()) {
    await client.exec(sql);
  }
}

async function providerOf(ref: string): Promise<string> {
  const res = await client.query<{ provider: string }>(
    `SELECT provider FROM virtual_accounts WHERE account_reference = $1`,
    [ref],
  );
  return res.rows[0]?.provider;
}

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(PRE_MIGRATION_DDL);
});

describe("labelling 9PSB accounts", () => {
  it.each([
    ["9PSB", "9PSB"],
    ["lowercase", "9psb"],
    ["spaced", "9 PSB"],
    ["full name", "9 Payment Service Bank"],
    ["decorated with an environment marker", "9PSB (Dev)"],
    ["decorated with a staging marker", "9 Payment Service Bank [STAGING]"],
  ])("labels a %s bank name as psb", async (_label, bankName) => {
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name)
      VALUES ('u1', 'REF-1', 'ADA OBI', '1100072516', '${bankName}');
    `);
    await runMigration();
    expect(await providerOf("REF-1")).toBe("psb");
  });

  it("labels by bank code even when the name is missing or unhelpful", async () => {
    // 9PSB does not always echo a bank name; the code is the other positive signal.
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, bank_code)
      VALUES ('u1', 'REF-CODE', 'ADA OBI', '1100072516', '', '120001');
    `);
    await runMigration();
    expect(await providerOf("REF-CODE")).toBe("psb");
  });
});

describe("labelling legacy accounts", () => {
  it("labels a Wema account as legacy", async () => {
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, bank_code)
      VALUES ('u2', 'REF-WEMA', 'MUSA BELLO', '9098115792', 'Wema Bank (Dev)', '035');
    `);
    await runMigration();
    expect(await providerOf("REF-WEMA")).toBe("legacy");
  });

  it("labels a row with a contract_code as legacy, whatever its bank name claims", async () => {
    /*
     * `contract_code` is a Monnify-only concept — 9PSB has no such field and our
     * provisioning writes NULL — so a non-null value is positive proof of a legacy row.
     * It is checked FIRST, before any bank-name matching, precisely so a legacy row that
     * happens to carry a 9PSB-looking name cannot be promoted.
     */
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, bank_code, contract_code)
      VALUES ('u3', 'REF-CONTRACT', 'NGOZI EZE', '9098115792', '9PSB', '120001', 'MNFY_CONTRACT_1');
    `);
    await runMigration();
    expect(await providerOf("REF-CONTRACT")).toBe("legacy");
  });

  it("labels a row whose all_accounts holds several collection banks as legacy", async () => {
    /*
     * The other Monnify fingerprint: `all_accounts` existed to hold the multiple
     * collection banks one reference could be funded through. 9PSB returns exactly one
     * wallet, so a second element predates it.
     */
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, all_accounts)
      VALUES ('u4', 'REF-MULTI', 'TOLU ADE', '9098115792', '9PSB',
        '[{"bankName":"Wema Bank","accountNumber":"9098115792"},{"bankName":"Sterling Bank","accountNumber":"8012345678"}]');
    `);
    await runMigration();
    expect(await providerOf("REF-MULTI")).toBe("legacy");
  });

  it("does NOT mislabel a single-element all_accounts written by 9PSB provisioning", async () => {
    // Current provisioning writes a one-element array; that must stay `psb`.
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, all_accounts)
      VALUES ('u5', 'REF-SINGLE', 'ADA OBI', '1100072516', '9PSB',
        '[{"bankName":"9PSB","accountNumber":"1100072516"}]');
    `);
    await runMigration();
    expect(await providerOf("REF-SINGLE")).toBe("psb");
  });

  it("is not confused by a bank name containing a comma", async () => {
    // The array test is a JSON length check, not a LIKE on the text, so a name with a
    // comma in it cannot be read as multiple accounts.
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, all_accounts)
      VALUES ('u6', 'REF-COMMA', 'ADA OBI', '1100072516', '9PSB',
        '[{"bankName":"9PSB, Nigeria","accountNumber":"1100072516"}]');
    `);
    await runMigration();
    expect(await providerOf("REF-COMMA")).toBe("psb");
  });
});

describe("failing closed", () => {
  it.each([
    ["an unrecognised bank", "Sterling Bank", null],
    ["an empty bank name", "", null],
    ["a bank name that merely mentions payment", "Some Payment Company", null],
  ])("labels %s as legacy", async (_label, bankName, bankCode) => {
    /*
     * An allowlist, deliberately. The inverse — denylist Wema, keep everything else —
     * is what the application used to do and it fails OPEN: any provider name nobody
     * thought to list would be treated as approved. Closed means the customer is offered
     * a real account, which is recoverable.
     */
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, bank_code)
      VALUES ('u7', 'REF-UNKNOWN', 'ADA OBI', '1100072516', '${bankName}', ${bankCode ? `'${bankCode}'` : "NULL"});
    `);
    await runMigration();
    expect(await providerOf("REF-UNKNOWN")).toBe("legacy");
  });

  it("sets the column NOT NULL with a legacy default, so a future insert cannot be unlabelled", async () => {
    await runMigration();
    const res = await client.query<{ is_nullable: string; column_default: string }>(`
      SELECT is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'virtual_accounts' AND column_name = 'provider';
    `);
    expect(res.rows[0].is_nullable).toBe("NO");
    expect(res.rows[0].column_default).toContain("legacy");
  });
});

describe("idempotency and the uniqueness constraint", () => {
  it("can be run twice without changing the outcome", async () => {
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name)
      VALUES ('u8', 'REF-A', 'ADA OBI', '1100072516', '9PSB'),
             ('u9', 'REF-B', 'MUSA BELLO', '9098115792', 'Wema Bank (Dev)');
    `);
    await runMigration();
    await runMigration();
    expect(await providerOf("REF-A")).toBe("psb");
    expect(await providerOf("REF-B")).toBe("legacy");
  });

  it("creates the partial unique index on active account numbers", async () => {
    await runMigration();
    const res = await client.query<{ indexname: string }>(`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'virtual_accounts'
        AND indexname = 'virtual_accounts_active_account_number_idx';
    `);
    expect(res.rows).toHaveLength(1);
  });

  it("the index blocks a second ACTIVE row on one number but allows a retired duplicate", async () => {
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name)
      VALUES ('u10', 'REF-LIVE', 'ADA OBI', '1100072516', '9PSB');
    `);
    await runMigration();

    // A second active row on the same number is refused.
    await expect(
      client.exec(`
        INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, is_active)
        VALUES ('u11', 'REF-DUP-ACTIVE', 'SOMEONE ELSE', '1100072516', '9PSB', true);
      `),
    ).rejects.toThrow();

    /*
     * But a RETIRED duplicate is allowed. Legacy rows are kept as financial evidence,
     * and a number may legitimately be reissued later — a total unique constraint would
     * force us to delete history to reuse a number.
     */
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, is_active)
      VALUES ('u12', 'REF-DUP-RETIRED', 'OLD RECORD', '1100072516', 'Wema Bank (Dev)', false);
    `);
    const res = await client.query<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM virtual_accounts WHERE account_number = '1100072516'`,
    );
    // Coerced because a Postgres COUNT is a bigint: node-postgres hands it back as a
    // string, PGlite as a number, and this assertion is about the number of rows.
    expect(Number(res.rows[0].count)).toBe(2);
  });

  it("does not abort the whole migration when active duplicates already exist", async () => {
    /*
     * A database that already contains two active rows on one number cannot have the
     * index created. That must WARN rather than throw: the migration runs during boot,
     * and refusing to start would turn a data problem into an outage — while the
     * application-level guards are already refusing to attribute the ambiguous number,
     * so money is being held rather than misdirected.
     */
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name)
      VALUES ('u13', 'REF-DUP-1', 'MUSA BELLO', '9098115792', 'Wema Bank (Dev)'),
             ('u14', 'REF-DUP-2', 'NGOZI EZE', '9098115792', 'Wema Bank (Dev)');
    `);

    await expect(runMigration()).resolves.not.toThrow();

    // Labelling still happened even though the index could not be created.
    expect(await providerOf("REF-DUP-1")).toBe("legacy");
    expect(await providerOf("REF-DUP-2")).toBe("legacy");
  });
});
