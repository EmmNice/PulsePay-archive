/**
 * Cross-user isolation, executed against real Postgres.
 *
 * ## Why this exists alongside idor-ownership-audit.test.ts
 *
 * That file is a SOURCE audit: it proves the ownership clause is written. This one proves
 * the clause WORKS. Those are different claims, and the gap between them is where the
 * interesting bugs live — a predicate can be present and still be wrong:
 *
 *   - `or(a, b)` where the ownership term binds to only one branch, so one arm of the
 *     disjunction is unscoped. `walletStatementScope` is exactly an `or(...)`, and the
 *     dispute route combines it with a second `or(...)` over two reference columns. Two
 *     nested disjunctions joined by an `and` is precisely the shape that silently loses a
 *     scoping term to operator precedence, and no amount of reading proves it did not.
 *   - a `uuid` column compared against a text parameter, which can throw or coerce
 *     depending on the cast.
 *
 * So these tests seed two customers with adjacent data and assert that the real SQL the
 * real handlers use returns the owner's row and NOTHING of the neighbour's. PGlite is real
 * Postgres, so the operator precedence and the casts are the production ones.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq, or, sql } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { transactions, disputes, virtualCards, vaultSavings, notifications } = schema;
const { storage } = await import("../storage");

/** Two customers, adjacent ids, adjacent wallets — the setup an off-by-one predicate passes. */
const ALICE = "user-alice";
const BOB = "user-bob";
const ALICE_WALLET = 1;
const BOB_WALLET = 2;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      balance numeric(14,2) NOT NULL DEFAULT 0
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(14,2) NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'completed',
      note text,
      gateway_transaction_reference text,
      available_balance_before numeric(14,2),
      available_balance_after numeric(14,2),
      created_at timestamp DEFAULT now(),
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE disputes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      transaction_ref text NOT NULL,
      transaction_type text NOT NULL DEFAULT 'transfer',
      amount numeric(10,2) NOT NULL,
      user_id text NOT NULL,
      issue_type text NOT NULL,
      status text NOT NULL DEFAULT 'PENDING',
      user_comment text,
      admin_notes text,
      recipient_name text,
      recipient_bank text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      card_id varchar NOT NULL,
      user_id varchar NOT NULL,
      currency varchar,
      status varchar,
      balance numeric(14,2) DEFAULT 0,
      is_frozen boolean DEFAULT false,
      provider varchar
    );
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      name varchar,
      balance numeric(14,2) DEFAULT 0,
      is_broken boolean DEFAULT false
    );
    CREATE TABLE notifications (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      title text,
      body text,
      type text,
      is_read boolean DEFAULT false,
      created_at timestamp DEFAULT now()
    );
  `);
});

/** Alice's and Bob's references, learned after seeding. */
let aliceRef = "";
let bobRef = "";

beforeEach(async () => {
  await client.exec(`
    DELETE FROM disputes; DELETE FROM transactions; DELETE FROM wallets;
    DELETE FROM virtual_cards; DELETE FROM vault_savings; DELETE FROM notifications;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
  `);
  await client.query(`INSERT INTO wallets (user_id, balance) VALUES ($1, 5000), ($2, 5000)`, [
    ALICE,
    BOB,
  ]);
  // One debit each, same amount and type, so only the wallet distinguishes them.
  const a = await client.query<{ wallet_transaction_reference: string }>(
    `INSERT INTO transactions (from_wallet_id, amount, type, gateway_transaction_reference)
     VALUES ($1, 1500.00, 'transfer_out', 'GW-ALICE') RETURNING wallet_transaction_reference`,
    [ALICE_WALLET],
  );
  const b = await client.query<{ wallet_transaction_reference: string }>(
    `INSERT INTO transactions (from_wallet_id, amount, type, gateway_transaction_reference)
     VALUES ($1, 1500.00, 'transfer_out', 'GW-BOB') RETURNING wallet_transaction_reference`,
    [BOB_WALLET],
  );
  aliceRef = a.rows[0].wallet_transaction_reference;
  bobRef = b.rows[0].wallet_transaction_reference;
});

/**
 * The exact predicate `POST /api/disputes` uses to resolve a disputed transaction.
 * Reproduced rather than imported because it is inline in the route; if the route changes
 * shape, `idor-ownership-audit.test.ts` fails on the source and this stays honest about
 * what it is testing.
 */
function disputeLookup(walletId: number, reference: string) {
  return testDb
    .select({
      id: transactions.id,
      fromWalletId: transactions.fromWalletId,
      toWalletId: transactions.toWalletId,
      amount: transactions.amount,
      type: transactions.type,
    })
    .from(transactions)
    .where(
      and(
        or(
          eq(sql`${transactions.walletTransactionReference}::text`, reference),
          eq(transactions.gatewayTransactionReference, reference),
        ),
        storage.walletStatementScope(walletId),
      ),
    );
}

describe("disputing a transaction by reference", () => {
  it("finds the caller's own transaction by its wallet reference", async () => {
    const rows = await disputeLookup(ALICE_WALLET, aliceRef);
    expect(rows).toHaveLength(1);
    expect(rows[0].fromWalletId).toBe(ALICE_WALLET);
  });

  it("finds it by the provider's reference too", async () => {
    const rows = await disputeLookup(ALICE_WALLET, "GW-ALICE");
    expect(rows).toHaveLength(1);
    expect(rows[0].fromWalletId).toBe(ALICE_WALLET);
  });

  it("returns NOTHING for a neighbour's wallet reference", async () => {
    /*
     * The headline claim. Two nested `or(...)`s joined by an `and` is the shape where a
     * scoping term gets lost to operator precedence, and the result would be that Alice
     * can dispute Bob's transaction — filing a claim about a payment that is not hers, for
     * an amount read off Bob's row, into an operator's refund queue.
     */
    expect(await disputeLookup(ALICE_WALLET, bobRef)).toHaveLength(0);
    expect(await disputeLookup(ALICE_WALLET, "GW-BOB")).toHaveLength(0);
    // And symmetrically, so the test cannot pass by Alice's wallet id happening to sort first.
    expect(await disputeLookup(BOB_WALLET, aliceRef)).toHaveLength(0);
    expect(await disputeLookup(BOB_WALLET, "GW-ALICE")).toHaveLength(0);
  });

  it("returns nothing for a reference that exists for nobody", async () => {
    expect(await disputeLookup(ALICE_WALLET, "GW-NOBODY")).toHaveLength(0);
    // A well-formed but unused uuid — proves the ::text cast does not throw on a miss.
    expect(await disputeLookup(ALICE_WALLET, "00000000-0000-0000-0000-000000000000")).toHaveLength(0);
  });

  it("does not throw on a reference that is not a uuid at all", async () => {
    /*
     * `wallet_transaction_reference` is a `uuid` column. Comparing it to arbitrary client
     * text without the `::text` cast raises `invalid input syntax for type uuid`, which the
     * route would surface as a 500 — and a 500-vs-404 split is itself an oracle telling an
     * attacker which inputs are even reference-shaped.
     */
    await expect(disputeLookup(ALICE_WALLET, "not-a-uuid-at-all")).resolves.toHaveLength(0);
    await expect(disputeLookup(ALICE_WALLET, "'; DROP TABLE transactions; --")).resolves.toHaveLength(0);

    // The table is still there, i.e. the parameter really was bound, not interpolated.
    const still = await client.query(`SELECT count(*)::int AS n FROM transactions`);
    expect((still.rows[0] as any).n).toBe(2);
  });

  it("a dispute row records the OWNER, and the amount from the transaction", async () => {
    const [tx] = await disputeLookup(ALICE_WALLET, aliceRef);
    const [row] = await testDb
      .insert(disputes)
      .values({
        userId: ALICE,
        transactionRef: aliceRef,
        issueType: "not_received",
        userComment: null,
        transactionType: tx.type,
        amount: tx.amount,
      })
      .returning({
        userId: disputes.userId,
        amount: disputes.amount,
        status: disputes.status,
        adminNotes: disputes.adminNotes,
      });

    expect(row.userId).toBe(ALICE);
    expect(row.amount).toBe("1500.00");
    // Server-owned columns took their defaults because the insert omitted them.
    expect(row.status).toBe("PENDING");
    expect(row.adminNotes).toBeNull();
  });
});

describe("the storage helpers that other routes delegate ownership to", () => {
  it("markNotificationRead and deleteNotification touch only the owner's row", async () => {
    const seeded = await client.query<{ id: number }>(
      `INSERT INTO notifications (user_id, title, body, type) VALUES
         ($1,'a','a','info'), ($2,'b','b','info') RETURNING id`,
      [ALICE, BOB],
    );
    const aliceNote = seeded.rows[0].id;
    const bobNote = seeded.rows[1].id;

    // Alice aiming at Bob's notification: the call succeeds and changes nothing. These
    // routes answer 200 either way — deliberately the least informative shape there is —
    // so "no mutation" is the only observable the test can assert.
    await storage.markNotificationRead(bobNote, ALICE);
    await storage.deleteNotification(ALICE, bobNote);

    const bobRow = await testDb
      .select({ id: notifications.id, isRead: notifications.isRead })
      .from(notifications)
      .where(eq(notifications.id, bobNote));
    expect(bobRow).toHaveLength(1);
    expect(bobRow[0].isRead).toBe(false);

    // And the same calls DO work on her own, so the test is not passing because the
    // helpers are simply broken.
    await storage.markNotificationRead(aliceNote, ALICE);
    const aliceRow = await testDb
      .select({ id: notifications.id, isRead: notifications.isRead })
      .from(notifications)
      .where(eq(notifications.id, aliceNote));
    expect(aliceRow[0].isRead).toBe(true);
  });
});

describe("adjacent-object isolation for the id-bearing card and vault routes", () => {
  it("a card lookup scoped by userId cannot reach another customer's card", async () => {
    await client.query(
      `INSERT INTO virtual_cards (card_id, user_id, currency, status) VALUES
         ('card-alice', $1, 'USD', 'active'), ('card-bob', $2, 'USD', 'active')`,
      [ALICE, BOB],
    );

    // The predicate all seventeen card routes share.
    const cardCols = { id: virtualCards.id, cardId: virtualCards.cardId, userId: virtualCards.userId };
    const own = await testDb
      .select(cardCols)
      .from(virtualCards)
      .where(and(eq(virtualCards.cardId, "card-alice"), eq(virtualCards.userId, ALICE)));
    const foreign = await testDb
      .select(cardCols)
      .from(virtualCards)
      .where(and(eq(virtualCards.cardId, "card-bob"), eq(virtualCards.userId, ALICE)));

    expect(own).toHaveLength(1);
    expect(foreign).toHaveLength(0);
  });

  it("a vault lookup scoped by userId cannot reach another customer's vault", async () => {
    const seeded = await client.query<{ id: number }>(
      `INSERT INTO vault_savings (user_id, name) VALUES ($1,'alice-goal'), ($2,'bob-goal') RETURNING id`,
      [ALICE, BOB],
    );
    const bobVault = seeded.rows[1].id;

    const foreign = await testDb
      .select({ id: vaultSavings.id, userId: vaultSavings.userId })
      .from(vaultSavings)
      .where(and(eq(vaultSavings.id, bobVault), eq(vaultSavings.userId, ALICE)));

    expect(foreign).toHaveLength(0);
  });
});
