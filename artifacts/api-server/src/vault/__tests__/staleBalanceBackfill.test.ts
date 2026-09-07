/**
 * The half of the zeroing fix that was missing.
 *
 * ## What was reported
 *
 * A customer withdrew ₦1,000 from a vault on 3 September. The money reached their wallet — there is
 * a `vault_withdrawal` credit for it — and the vault went on displaying "₦1,000.00 of ₦5,000.00".
 * They reported it as the bug not being fixed, and they were right.
 *
 * `storage.withdrawFromVault` had been corrected to zero `saved_amount` in the claim. But a fix on
 * the write path only governs FUTURE withdrawals, and `saved_amount` is a STORED column, so every
 * vault emptied before that deploy kept its pre-withdrawal figure and every reader believed it.
 * Fixing the writer and leaving the bad rows is half a fix.
 *
 * ## The property that matters most here is the REFUSAL
 *
 * `is_broken = true` is not sufficient authority to erase a balance. If a vault was marked broken
 * but the credit never landed — the exact failure the old two-statement sweep could produce, and
 * the reason it was made atomic — then that balance is the ONLY surviving record that the customer
 * is owed the money. Clearing it would turn a visible display bug into a silent, permanent loss of
 * someone's savings.
 *
 * So the backfill requires evidence, and the test below that proves it refuses is more important
 * than the one that proves it corrects.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const client = new PGlite();

/**
 * The migration's UPDATE, verbatim from `migrate_vault_stale_balances.ts`.
 *
 * Copied rather than imported because that module binds to the app's `pg` pool at import time and
 * this runs against PGlite. The SQL is the thing under test, so it is kept character-identical —
 * and `sqlMatchesMigration` below fails if the two drift, which is what makes the copy safe.
 */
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
    // The exact reported shape: broken, still showing ₦1,000, with a matching credit on record.
    const id = await seedVault("tent", 1000, true);
    await credit("tent", 1000);

    const r: any = await client.query(BACKFILL);
    expect(r.affectedRows ?? 1).toBeGreaterThan(0);
    expect(await balanceOf(id)).toBe(0);
  });

  it("also accepts a maturity payout as evidence", async () => {
    // The cron path credits `vault_maturity`, not `vault_withdrawal`.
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
    /*
     * The most important test in this file. A vault marked withdrawn with no credit means either
     * the customer is owed the money or the payout was never recorded. That balance is the only
     * evidence of the debt — clearing it would turn a display bug into a silent, permanent loss.
     */
    const id = await seedVault("orphan", 7500, true);
    // No credit inserted.
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(7500);
  });

  it("does not accept a FAILED credit as evidence", async () => {
    // A reversed or failed transaction did not pay anybody.
    const id = await seedVault("tent", 1000, true);
    await credit("tent", 1000, "vault_withdrawal", "failed");
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(1000);
  });

  it("does not accept another customer's credit as evidence", async () => {
    /*
     * The evidence lookup joins through `wallets.user_id`. Matching on the note alone would let
     * one customer's payout justify zeroing another's vault of the same name — and "Savings" is
     * not an unusual name.
     */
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
    /*
     * A pending payout owns that row: cancelling it restores the principal from
     * `vault_payouts.gross_amount`, and the vault is supposed to read zero meanwhile. Clearing it
     * here would be harmless today but would race the settlement job for no reason.
     */
    const id = await seedVault("holding", 3000, true);
    await credit("holding", 3000);
    await client.query(`INSERT INTO vault_payouts (vault_id, status) VALUES (${id}, 'pending')`);
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(3000);
  });

  it("never touches a vault that is not broken", async () => {
    // An open vault's balance is real money. This migration must be incapable of clearing one.
    const id = await seedVault("live", 4000, false);
    await credit("live", 4000);
    await client.query(BACKFILL);
    expect(await balanceOf(id)).toBe(4000);
  });
});

describe("the SQL under test is the SQL that ships", () => {
  it("matches migrate_vault_stale_balances.ts character for character", async () => {
    /*
     * The statement is duplicated into this file because the migration module binds to the app's
     * `pg` pool at import time. That duplication is only safe if it cannot drift — otherwise these
     * tests would go on passing against a statement nobody runs, which is the worst outcome
     * available to a test.
     */
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", "..", "migrate_vault_stale_balances.ts"), "utf8");
    const normalise = (s: string) => s.replace(/\s+/g, " ").trim();
    expect(normalise(src)).toContain(normalise(BACKFILL));
  });
});
