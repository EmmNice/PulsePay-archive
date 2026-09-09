/**
 * A settled transfer settles its statement line, against a real Postgres.
 *
 * ## The gap
 *
 * The transfer route writes its `transactions` row inside the debit transaction as
 * `pending`, and its comment states the intent: the deterministic `PP-XFER-<id>`
 * reference means "this row is joinable to its bank_transfers row and **a later
 * requery can settle both**".
 *
 * It could not. `updateBankTransferStatus` wrote to `bank_transfers` and nothing else,
 * so a transfer settled anywhere other than in its original request — by the 5-minute
 * reconciler, by an admin requery, or by the refund flag — left the statement line
 * `pending` for ever.
 *
 * PRODUCTION VERIFIED, 2026-09-09: `bank_transfers` 3 read `status=failed`,
 * `refund_status=REQUESTED`, while `transactions` 146 for the same ₦1,050 still read
 * `pending`.
 *
 * Two consequences, and the second is not cosmetic:
 *
 *   1. The customer's statement shows a debit that never resolves, and after an
 *      approved refund it sits beside the reversal credit.
 *   2. `dailySpendScope` counts `status = 'completed'` only. A transfer that really
 *      left, but was confirmed by the reconciler rather than by the request, never
 *      counted towards the customer's KYC daily limit.
 *
 * ## Why a database test
 *
 * The guarantee is a conditional UPDATE — matched on a reference, filtered on
 * `pending`. Asserting the source contains an `update` proves nothing about which rows
 * it matches, and "matches nothing" is exactly how this failed. PGlite is real
 * Postgres in-process, so the predicate is adjudicated by an actual planner.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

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

const { storage, transferLedgerReference } = await import("../storage");

const USER = "user-xfer-1";

beforeAll(async () => {
  /*
   * Literal DDL, mirroring the model — the convention in this suite. `deletion_state`
   * is included on `users` because a NULL where the model has NOT NULL DEFAULT has
   * already made a healthy query look broken once; see the handover's note on it.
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
    CREATE TABLE bank_transfers (
      id                       serial PRIMARY KEY,
      user_id                  text NOT NULL,
      wallet_id                integer NOT NULL,
      amount                   numeric(10,2) NOT NULL,
      fee                      numeric(10,2) NOT NULL DEFAULT 0,
      recipient_bank_code      text,
      recipient_bank_name      text,
      recipient_account_number text,
      recipient_account_name   text,
      narration                text,
      status                   text NOT NULL DEFAULT 'pending',
      gateway_reference        text,
      created_at               timestamp NOT NULL DEFAULT now(),
      refund_status            text,
      refund_reason            text,
      refund_actioned_by       text,
      refund_actioned_at       timestamp
    );
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM transactions; DELETE FROM bank_transfers; DELETE FROM wallets;");
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE bank_transfers_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterAll(async () => {
  await client.close();
});

/** A pending transfer with the pending statement line the route writes beside it. */
async function seedPendingTransfer(opts: { amount?: string; fee?: string } = {}) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, '5000.00') RETURNING id`,
    [USER],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number, status)
     VALUES ($1, $2, $3, $4, 'FATAI GANIU', '1100011303', 'pending') RETURNING id`,
    [USER, walletId, opts.amount ?? "1000.00", opts.fee ?? "50.00"],
  );
  const transferId = t.rows[0]!.id;
  const ledger = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, direction, gateway_transaction_reference, note)
     VALUES ($1, $2, 'bank_transfer', 'pending', 'DEBIT', $3, 'Bank transfer to FATAI GANIU')
     RETURNING id`,
    [walletId, "1050.00", transferLedgerReference(transferId)],
  );
  return { walletId, transferId, ledgerId: ledger.rows[0]!.id };
}

const ledgerStatus = async (id: number): Promise<string> => {
  const r = await client.query<{ status: string }>(`SELECT status FROM transactions WHERE id = $1`, [id]);
  return r.rows[0]!.status;
};

const transferStatus = async (id: number): Promise<string> => {
  const r = await client.query<{ status: string }>(`SELECT status FROM bank_transfers WHERE id = $1`, [id]);
  return r.rows[0]!.status;
};

describe("the reference both tables are joined on", () => {
  it("is one expression, so the two sides cannot drift", () => {
    expect(transferLedgerReference(3)).toBe("PP-XFER-3");
  });
});

describe("a transfer confirmed later settles its statement line", () => {
  it("marks the ledger row completed when the reconciler confirms SUCCESS", async () => {
    /*
     * The limit hole. Before this, a transfer confirmed by the 5-minute reconciler
     * stayed `pending` on the statement — and `dailySpendScope` counts `completed`
     * only, so money that had genuinely left never counted against the daily limit.
     */
    const { transferId, ledgerId } = await seedPendingTransfer();

    await storage.updateBankTransferStatus(transferId, "completed", "PP-XFER-1");

    expect(await transferStatus(transferId)).toBe("completed");
    expect(await ledgerStatus(ledgerId)).toBe("completed");
  });

  it("marks the ledger row failed when the transfer is flagged for refund", async () => {
    /*
     * Exactly the production row: transfer `failed` + `REQUESTED`, statement line
     * left `pending`.
     */
    const { transferId, ledgerId } = await seedPendingTransfer();

    const flagged = await storage.flagTransferForRefund(
      transferId,
      "Provider reported the transfer failed. (9PSB responseCode 43: Transaction not found)",
    );

    expect(flagged).toEqual({ flagged: true });
    expect(await transferStatus(transferId)).toBe("failed");
    expect(await ledgerStatus(ledgerId)).toBe("failed");
  });

  it("settles the line on an idempotent redelivery of the same outcome", async () => {
    /*
     * The interrupted-first-attempt case: `bank_transfers` already says `completed`
     * and the ledger row does not. A redelivery is not an error and must still close
     * the gap, or the one path most likely to have left it open is the one path that
     * never fixes it.
     */
    const { transferId, ledgerId } = await seedPendingTransfer();
    await client.query(`UPDATE bank_transfers SET status = 'completed' WHERE id = $1`, [transferId]);
    expect(await ledgerStatus(ledgerId)).toBe("pending");

    await storage.updateBankTransferStatus(transferId, "completed");

    expect(await ledgerStatus(ledgerId)).toBe("completed");
  });
});

describe("approving the refund closes a line flagged before this existed", () => {
  /*
   * The retrospective case, and the reason it is a separate path rather than dead
   * code. Approval can normally only act on a transfer `flagTransferForRefund`
   * already settled the line for — but a transfer flagged BEFORE that settlement
   * shipped still has a `pending` line and nothing else will ever look at it: the
   * transfer is no longer `pending`, so no reconciler and no requery revisits it.
   * Production has one such row.
   */
  it("settles a line left pending by an older flag", async () => {
    const { walletId, transferId, ledgerId } = await seedPendingTransfer();
    // The state production is in: flagged and awaiting approval, line still pending.
    await client.query(
      `UPDATE bank_transfers SET status = 'failed', refund_status = 'REQUESTED' WHERE id = $1`,
      [transferId],
    );
    expect(await ledgerStatus(ledgerId)).toBe("pending");

    const result = await storage.approveTransferRefund(transferId, "admin-1");

    expect(result).toEqual({ refunded: 1050 });
    expect(await ledgerStatus(ledgerId)).toBe("failed");
    // And the money is back, once.
    const w = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
    expect(Number(w.rows[0]!.balance)).toBeCloseTo(6050, 2);
  });

  it("does not credit twice when approval is repeated", async () => {
    /*
     * The guarantee that must survive the addition above: only a REQUESTED refund is
     * actioned, so a second approval is a no-op and cannot move money again.
     */
    const { walletId, transferId } = await seedPendingTransfer();
    await client.query(
      `UPDATE bank_transfers SET status = 'failed', refund_status = 'REQUESTED' WHERE id = $1`,
      [transferId],
    );

    await storage.approveTransferRefund(transferId, "admin-1");
    const second = await storage.approveTransferRefund(transferId, "admin-1");

    expect(second).toBeNull();
    const w = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
    expect(Number(w.rows[0]!.balance)).toBeCloseTo(6050, 2);
  });
});

describe("what it must not touch", () => {
  it("leaves a ledger row that is already terminal alone", async () => {
    /*
     * Forward transitions only, matching the guard `updateBankTransferStatus` applies
     * to its own row. A redelivery or a race must not walk a settled row backwards.
     */
    const { transferId, ledgerId } = await seedPendingTransfer();
    await client.query(`UPDATE transactions SET status = 'completed' WHERE id = $1`, [ledgerId]);

    await storage.flagTransferForRefund(transferId, "flagged after the line had settled");

    expect(await ledgerStatus(ledgerId)).toBe("completed");
  });

  it("touches only the row belonging to THIS transfer", async () => {
    /*
     * `PP-XFER-1` must not match `PP-XFER-11`. The match is an equality on the whole
     * reference, not a prefix — a `LIKE 'PP-XFER-1%'` would settle another
     * customer's transfer, which is the kind of thing a prefix match does quietly.
     */
    const first = await seedPendingTransfer();
    const second = await seedPendingTransfer();
    // Force the second reference to be the first's with a digit appended.
    await client.query(
      `UPDATE transactions SET gateway_transaction_reference = $1 WHERE id = $2`,
      [`${transferLedgerReference(first.transferId)}1`, second.ledgerId],
    );

    await storage.updateBankTransferStatus(first.transferId, "completed");

    expect(await ledgerStatus(first.ledgerId)).toBe("completed");
    expect(await ledgerStatus(second.ledgerId), "a neighbouring reference was settled too").toBe("pending");
  });

  it("does not settle a row of another type carrying the same reference", async () => {
    /*
     * `type = 'bank_transfer'` is part of the match. A refund or reversal row stamped
     * with the same reference for traceability must not be settled by the transfer's
     * own settlement.
     */
    const { walletId, transferId, ledgerId } = await seedPendingTransfer();
    const other = await client.query<{ id: number }>(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, direction, gateway_transaction_reference, note)
       VALUES ($1, '1050.00', 'reversal', 'pending', 'CREDIT', $2, 'Refund') RETURNING id`,
      [walletId, transferLedgerReference(transferId)],
    );

    await storage.updateBankTransferStatus(transferId, "completed");

    expect(await ledgerStatus(ledgerId)).toBe("completed");
    expect(await ledgerStatus(other.rows[0]!.id)).toBe("pending");
  });

  it("does not settle anything for a non-terminal status", async () => {
    const { transferId, ledgerId } = await seedPendingTransfer();
    // `pending` → `pending` is a no-op transition, and must not rewrite the line.
    await storage.updateBankTransferStatus(transferId, "pending");
    expect(await ledgerStatus(ledgerId)).toBe("pending");
  });

  it("still settles the transfer when there is no ledger row to settle", async () => {
    /*
     * Rows written before the ledger line existed have no match. A no-op is
     * legitimate; throwing here would make a settleable transfer unsettleable.
     */
    const w = await client.query<{ id: number }>(
      `INSERT INTO wallets (user_id, balance) VALUES ($1, '100.00') RETURNING id`,
      [USER],
    );
    const t = await client.query<{ id: number }>(
      `INSERT INTO bank_transfers (user_id, wallet_id, amount, status)
       VALUES ($1, $2, '10.00', 'pending') RETURNING id`,
      [USER, w.rows[0]!.id],
    );

    await expect(storage.updateBankTransferStatus(t.rows[0]!.id, "completed")).resolves.toBeDefined();
    expect(await transferStatus(t.rows[0]!.id)).toBe("completed");
  });
});
