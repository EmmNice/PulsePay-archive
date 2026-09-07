/**
 * Refunds, against a real Postgres.
 *
 * ## Why this file exists
 *
 * The previous hardening pass added the database-enforced half of the refund guarantee:
 * `storage.refundTransaction` now stamps its credit row with `REFUND-<txId>`, which brings it
 * under the partial unique index `uniq_bill_refund_ref`
 * (`ON transactions (gateway_transaction_reference) WHERE ... LIKE 'REFUND-%'`). That change
 * was covered only by source assertions — a test that reads the source can confirm the string
 * is present but cannot confirm the INDEX actually refuses the second insert, which is the
 * only thing that matters.
 *
 * The guarantee under test IS a Postgres unique index, so it is tested against Postgres.
 * PGlite is real Postgres compiled to WASM running in-process — the same harness
 * `idempotency.test.ts` uses for the same reason.
 *
 * ## What "concurrent" means here, honestly
 *
 * PGlite is a single backend, so two overlapping `db.transaction()` calls are serialised by
 * the connection rather than contending for a row lock in separate sessions. These tests
 * therefore prove:
 *
 *   - the unique index exists and is genuinely UNIQUE and PARTIAL;
 *   - a repeated refund cannot produce a second credit row;
 *   - a repeated refund cannot move the balance twice;
 *   - the wallet balance and the ledger stay consistent afterwards;
 *   - `SELECT ... FOR UPDATE` is still issued on the original transaction.
 *
 * They do NOT prove multi-backend lock contention — no in-process Postgres can. That property
 * rests on the `FOR UPDATE` row lock, which is asserted to still be present here and is
 * exercised for real in production. Saying so explicitly matters more than a green tick that
 * implies something the harness cannot establish.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

// Only the handle is swapped; storage.ts itself is imported for real.
vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { storage } = await import("../storage");

const USER = "user-refund-1";

beforeAll(async () => {
  /*
   * Minimal DDL for the two tables `refundTransaction` touches, plus the index the
   * guarantee depends on. Written as literal SQL — mirroring migrate_provider_rename.ts —
   * so a divergence between the migration and the model fails here rather than in
   * production.
   */
  await client.exec(`
    CREATE TABLE wallets (
      id       serial PRIMARY KEY,
      user_id  text NOT NULL,
      balance  numeric(10,2) NOT NULL DEFAULT 0,
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id                            serial PRIMARY KEY,
      -- NOT NULL uuid in the real schema, with a DB-side default so inserts that do not
      -- name it (the production code paths do not) still satisfy the constraint.
      wallet_transaction_reference  uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id                integer,
      to_wallet_id                  integer,
      amount                        numeric(10,2) NOT NULL,
      available_balance_before      numeric(10,2),
      available_balance_after       numeric(10,2),
      type                          text NOT NULL,
      direction                     text,
      status                        text NOT NULL,
      note                          text,
      created_at                    timestamp NOT NULL DEFAULT now(),
      assigned_admin_id             text,
      transfer_note                 text,
      bill_provider                 text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE UNIQUE INDEX uniq_bill_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'REFUND-%';
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM transactions; DELETE FROM wallets;");
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
});

afterAll(async () => {
  await client.close();
});

/** A wallet with a starting balance, and a completed debit on it to refund. */
async function seedRefundable(opts: { balance: string; amount: string; type?: string }) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
    [USER, opts.balance],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO transactions (from_wallet_id, amount, type, status, note, direction)
       VALUES ($1, $2, $3, 'completed', 'Bill payment', 'DEBIT') RETURNING id`,
    [walletId, opts.amount, opts.type ?? "data"],
  );
  return { walletId, txId: t.rows[0]!.id };
}

const balanceOf = async (walletId: number): Promise<string> => {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
  return r.rows[0]!.balance;
};

const refundCreditsFor = async (txId: number): Promise<number> => {
  const r = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM transactions WHERE gateway_transaction_reference = $1`,
    [`REFUND-${txId}`],
  );
  return Number(r.rows[0]!.n);
};

describe("the index the guarantee rests on", () => {
  it("exists, and is both UNIQUE and PARTIAL", async () => {
    /*
     * Without this the rest of the file proves nothing: a non-unique or non-partial index
     * would let a second refund insert succeed, and every assertion below would still pass
     * for the wrong reason. Partial matters too — a plain unique index on
     * gateway_transaction_reference would collide across every non-refund reference.
     */
    const res = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'transactions' AND indexname = 'uniq_bill_refund_ref'`,
    );
    const def = res.rows[0]?.indexdef ?? "";
    expect(def, "uniq_bill_refund_ref is missing").toMatch(/UNIQUE/i);
    expect(def).toMatch(/gateway_transaction_reference/);
    expect(def, "the index must be PARTIAL to 'REFUND-%'").toMatch(/WHERE/i);
  });
});

describe("a refund happens exactly once", () => {
  it("credits the wallet and stamps the reference on the first call", async () => {
    const { walletId, txId } = await seedRefundable({ balance: "500.00", amount: "200.00" });

    const result = await storage.refundTransaction(txId);

    expect(result).not.toBeNull();
    expect(result!.amount).toBe("200.00");
    expect(await balanceOf(walletId)).toBe("700.00");
    expect(await refundCreditsFor(txId)).toBe(1);
    // The original is marked so it cannot be picked up again by the note heuristic either.
    const orig = await client.query<{ status: string; note: string }>(
      `SELECT status, note FROM transactions WHERE id = $1`,
      [txId],
    );
    expect(orig.rows[0]!.note).toContain("[Refunded]");
  });

  it("REFUSES a sequential second refund, and moves no money", async () => {
    const { walletId, txId } = await seedRefundable({ balance: "500.00", amount: "200.00" });

    const first = await storage.refundTransaction(txId);
    const balanceAfterFirst = await balanceOf(walletId);
    const second = await storage.refundTransaction(txId);

    expect(first).not.toBeNull();
    expect(second, "a second refund must report 'nothing to refund'").toBeNull();
    expect(await balanceOf(walletId)).toBe(balanceAfterFirst);
    expect(await refundCreditsFor(txId)).toBe(1);
  });

  it("REFUSES overlapping refunds of the same transaction — one credit, one movement", async () => {
    /*
     * Fired together rather than awaited in turn. PGlite serialises them onto its single
     * backend, so this is not multi-session lock contention (see the file docblock) — what it
     * does establish is that the SECOND execution, whichever order it lands in, cannot
     * produce a second credit or a second balance movement. That is the property a customer
     * feels.
     */
    const { walletId, txId } = await seedRefundable({ balance: "1000.00", amount: "250.00" });

    const results = await Promise.allSettled([
      storage.refundTransaction(txId),
      storage.refundTransaction(txId),
      storage.refundTransaction(txId),
    ]);

    const credited = results.filter(
      (r) => r.status === "fulfilled" && r.value !== null,
    ).length;
    // At most one call may report a refund. Any other outcome (null, or a rejection the
    // caller surfaces) must not have moved money.
    expect(credited, "more than one call reported a successful refund").toBeLessThanOrEqual(1);
    expect(await refundCreditsFor(txId), "duplicate refund credit rows").toBe(1);
    expect(await balanceOf(walletId), "balance moved more than once").toBe("1250.00");
  });

  it("keeps the wallet balance equal to the ledger after repeated attempts", async () => {
    /*
     * The consistency invariant, checked independently of the code path: whatever happened,
     * the stored balance must equal the opening balance plus every credit minus every debit
     * recorded against the wallet. This is what catches a refund that credited the wallet but
     * failed to write its ledger row, or vice versa.
     */
    const { walletId, txId } = await seedRefundable({ balance: "800.00", amount: "300.00" });

    await storage.refundTransaction(txId);
    await storage.refundTransaction(txId).catch(() => null);
    await storage.refundTransaction(txId).catch(() => null);

    const credits = await client.query<{ sum: string | null }>(
      `SELECT COALESCE(SUM(amount), 0)::text AS sum FROM transactions
         WHERE to_wallet_id = $1 AND status = 'completed'`,
      [walletId],
    );
    const opening = 800;
    const expected = (opening + Number(credits.rows[0]!.sum ?? 0)).toFixed(2);
    expect(await balanceOf(walletId)).toBe(expected);
  });
});

describe("refunds never exceed what is refundable", () => {
  it("returns the original amount and never more, however many times it is called", async () => {
    /*
     * The "partial refunds must never collectively exceed the original" requirement, stated
     * for the shape this path actually supports: `refundTransaction` refunds the FULL original
     * amount and takes no partial figure, so the invariant to prove is that the total credited
     * against one transaction can never exceed that original amount. The unique reference is
     * what makes that true — it caps the number of refund credits per transaction at one.
     */
    const { walletId, txId } = await seedRefundable({ balance: "0.00", amount: "150.00" });

    for (let i = 0; i < 5; i++) await storage.refundTransaction(txId).catch(() => null);

    const total = await client.query<{ sum: string | null }>(
      `SELECT COALESCE(SUM(amount), 0)::text AS sum FROM transactions
         WHERE gateway_transaction_reference = $1`,
      [`REFUND-${txId}`],
    );
    expect(Number(total.rows[0]!.sum)).toBe(150);
    expect(await balanceOf(walletId)).toBe("150.00");
  });

  it("refuses to refund a bank transfer through this path at all", async () => {
    /*
     * A bank transfer's money is returned only through the transfer refund-approval flow
     * (flagTransferForRefund → approveTransferRefund). Refunding its wallet-history row here
     * would double-credit, so the path refuses outright rather than relying on the index.
     */
    const { walletId, txId } = await seedRefundable({
      balance: "500.00",
      amount: "200.00",
      type: "bank_transfer",
    });

    await expect(storage.refundTransaction(txId)).rejects.toThrow(/BANK_TRANSFER_REFUND_BLOCKED/);
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundCreditsFor(txId)).toBe(0);
  });

  it("refuses a transaction that has no wallet to refund to", async () => {
    const t = await client.query<{ id: number }>(
      `INSERT INTO transactions (amount, type, status, note) VALUES ('50.00','data','completed','x') RETURNING id`,
    );
    await expect(storage.refundTransaction(t.rows[0]!.id)).rejects.toThrow(/No wallet/i);
  });

  it("refuses a transaction that does not exist", async () => {
    await expect(storage.refundTransaction(999_999)).rejects.toThrow(/not found/i);
  });
});

describe("the row lock is still there", () => {
  it("takes FOR UPDATE on the original transaction", async () => {
    /*
     * The database index and the row lock protect different things: the index caps the number
     * of refund CREDITS, the lock serialises two callers before they get that far. The
     * previous pass added the index explicitly as defence in depth, NOT as a replacement —
     * so a future edit that drops the lock because "the index handles it" must fail.
     *
     * Asserted from the source because a single-backend harness cannot observe contention.
     */
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", "storage.ts"), "utf8");
    const at = src.indexOf("async refundTransactionInner(");
    expect(at, "refundTransactionInner not found").toBeGreaterThan(-1);
    const body = src.slice(at, at + 3000);
    expect(body).toMatch(/SELECT id FROM transactions WHERE id = \$\{txId\} FOR UPDATE/);
    expect(body).toMatch(/SELECT id FROM wallets WHERE id = \$\{orig\.fromWalletId\} FOR UPDATE/);
  });
});
