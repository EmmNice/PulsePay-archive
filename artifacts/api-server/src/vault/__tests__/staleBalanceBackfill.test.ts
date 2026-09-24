import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const client = new PGlite();

const BACKFILL = `
    UPDATE vault_savings v
       SET saved_amount = '0.00'
     WHERE v.is_broken = true
       AND v.saved_amount::numeric > 0
       AND EXISTS (
         SELECT 1
           FROM transactions t
           JOIN wallets w ON w.id = t.to_wallet_id
          WHERE w.user_id = v.user_id
            AND t.type IN ('vault_withdrawal', 'vault_maturity')
            AND t.status = 'completed'
            AND t.note LIKE '%' || v.name || '%'
       )
       AND NOT EXISTS (
         SELECT 1 FROM vault_payouts p
          WHERE p.vault_id = v.id AND p.status = 'pending'
       )
  `;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY,
postal_code                   varchar
);
    CREATE TABLE wallets (id serial PRIMARY KEY, user_id varchar NOT NULL, balance numeric(12,2) NOT NULL DEFAULT 0);
    CREATE TABLE transactions (
      id serial PRIMARY KEY, from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL, type text NOT NULL,
      status text NOT NULL DEFAULT 'completed', note text,
      created_at timestamp NOT NULL DEFAULT now(),
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY, user_id varchar NOT NULL, name text NOT NULL,
      target_amount numeric(10,2) NOT NULL DEFAULT 5000,
      saved_amount numeric(10,2) NOT NULL DEFAULT 0,
      is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false
    );
    CREATE TABLE vault_payouts (
      id serial PRIMARY KEY, vault_id integer NOT NULL, status text NOT NULL DEFAULT 'pending'
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM vault_payouts; DELETE FROM vault_savings;
    DELETE FROM transactions; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id) VALUES ('u1');
    INSERT INTO wallets (id, user_id, balance) VALUES (1, 'u1', 1000.00);
    SELECT setval('wallets_id_seq', 1);
  `);
});

afterAll(async () => { await client.close(); });

async function seedVault(name: string, saved: number, broken: boolean): Promise<number> {
  const r: any = await client.query(
    `INSERT INTO vault_savings (user_id, name, saved_amount, is_broken)
     VALUES ('u1', '${name}', ${saved.toFixed(2)}, ${broken}) RETURNING id`);
  return r.rows[0].id;
}
async function credit(name: string, amount: number, type = "vault_withdrawal", status = "completed") {
  await client.query(
    `INSERT INTO transactions (to_wallet_id, amount, type, status, note)
     VALUES (1, ${amount.toFixed(2)}, '${type}', '${status}', 'Vault withdrawal: ${name}')`);
}
async function balanceOf(id: number): Promise<number> {
  const r: any = await client.query(`SELECT saved_amount::float AS b FROM vault_savings WHERE id=${id}`);
  return r.rows[0].b;
}

describe("it corrects the row that was reported", () => {
  it("zeroes a withdrawn vault whose payout is evidenced", async () => {
    const id = await seedVault("tent", 1000, true);
    await credit("tent", 1000);

    const r: any = await client.query(BACKFILL);
    expect(r.affectedRows ?? 1).toBeGreaterThan(0);
    expect(await balanceOf(id)).toBe(0);
  });

  it("also accepts a maturity payout as evidence", async () => {
    const id = await seedVault("rent", 2500, true);
    await credit("rent", 2500, "vault_maturity");
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(0);
  });

  it("is idempotent — a second run changes nothing", async () => {
    const id = await seedVault("tent", 1000, true);
    await credit("tent", 1000);
    await client.query(BACKFILL);
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(0);
  });
});

describe("it REFUSES to erase a balance it cannot account for", () => {
  it("leaves a broken vault with NO credit on record completely alone", async () => {
    const id = await seedVault("orphan", 7500, true);
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(7500);
  });

  it("does not accept a FAILED credit as evidence", async () => {
    const id = await seedVault("tent", 1000, true);
    await credit("tent", 1000, "vault_withdrawal", "failed");
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(1000);
  });

  it("does not accept another customer's credit as evidence", async () => {
    await client.exec(`
      INSERT INTO users (id) VALUES ('u2');
      INSERT INTO wallets (id, user_id, balance) VALUES (2, 'u2', 0);
      INSERT INTO transactions (to_wallet_id, amount, type, status, note)
        VALUES (2, 1000.00, 'vault_withdrawal', 'completed', 'Vault withdrawal: Savings');
    `);
    const id = await seedVault("Savings", 1000, true);
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(1000);
  });

  it("leaves a vault with a payout still in flight to the hold", async () => {
    const id = await seedVault("holding", 3000, true);
    await credit("holding", 3000);
    await client.query(`INSERT INTO vault_payouts (vault_id, status) VALUES (${id}, 'pending')`);
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(3000);
  });

  it("never touches a vault that is not broken", async () => {
    const id = await seedVault("live", 4000, false);
    await credit("live", 4000);
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(4000);
  });
});

describe("the SQL under test is the SQL that ships", () => {
  it("matches migrate_vault_stale_balances.ts character for character", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", "..", "migrate_vault_stale_balances.ts"), "utf8");
    const normalise = (s: string) => s.replace(/\s+/g, " ").trim();
    expect(normalise(src)).toContain(normalise(BACKFILL));
  });
});
