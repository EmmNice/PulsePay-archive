import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { virtualAccountProviderCommands } = await import("../migrate_virtual_account_provider.js");

const client = new PGlite();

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
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, bank_code, contract_code)
      VALUES ('u3', 'REF-CONTRACT', 'NGOZI EZE', '9098115792', '9PSB', '120001', 'MNFY_CONTRACT_1');
    `);
    await runMigration();
    expect(await providerOf("REF-CONTRACT")).toBe("legacy");
  });

  it("labels a row whose all_accounts holds several collection banks as legacy", async () => {
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, all_accounts)
      VALUES ('u4', 'REF-MULTI', 'TOLU ADE', '9098115792', '9PSB',
        '[{"bankName":"Wema Bank","accountNumber":"9098115792"},{"bankName":"Sterling Bank","accountNumber":"8012345678"}]');
    `);
    await runMigration();
    expect(await providerOf("REF-MULTI")).toBe("legacy");
  });

  it("does NOT mislabel a single-element all_accounts written by 9PSB provisioning", async () => {
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, all_accounts)
      VALUES ('u5', 'REF-SINGLE', 'ADA OBI', '1100072516', '9PSB',
        '[{"bankName":"9PSB","accountNumber":"1100072516"}]');
    `);
    await runMigration();
    expect(await providerOf("REF-SINGLE")).toBe("psb");
  });

  it("is not confused by a bank name containing a comma", async () => {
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

    await expect(
      client.exec(`
        INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, is_active)
        VALUES ('u11', 'REF-DUP-ACTIVE', 'SOMEONE ELSE', '1100072516', '9PSB', true);
      `),
    ).rejects.toThrow();

    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, is_active)
      VALUES ('u12', 'REF-DUP-RETIRED', 'OLD RECORD', '1100072516', 'Wema Bank (Dev)', false);
    `);
    const res = await client.query<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM virtual_accounts WHERE account_number = '1100072516'`,
    );
    expect(Number(res.rows[0].count)).toBe(2);
  });

  it("does not abort the whole migration when active duplicates already exist", async () => {
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name)
      VALUES ('u13', 'REF-DUP-1', 'MUSA BELLO', '9098115792', 'Wema Bank (Dev)'),
             ('u14', 'REF-DUP-2', 'NGOZI EZE', '9098115792', 'Wema Bank (Dev)');
    `);

    await expect(runMigration()).resolves.not.toThrow();

    expect(await providerOf("REF-DUP-1")).toBe("legacy");
    expect(await providerOf("REF-DUP-2")).toBe("legacy");
  });
});
