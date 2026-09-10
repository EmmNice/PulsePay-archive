/**
 * ─────────────────────────────────────────────────────────────────────────────
 * A confirmed-failed transfer returns the customer's money by itself.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The defect
 *
 * Reported as: "have you solved this issue of debiting customer account when failed transaction
 * happen or no api call". It had not been. Every failure route on the external-transfer path ended
 * at `flagTransferForRefund`, which sets a flag and moves no money, and the only crediting path
 * required an admin to press approve. The escalation that was supposed to fetch that admin writes a
 * `security_events` row rather than sending mail — deliberately, after a 32-emails-per-transfer
 * flood — so nothing paged anybody. The customer's money came back whenever somebody next happened
 * to open the admin panel. There was no ceiling on that.
 *
 * ## What is asserted here, and why it is a DB test
 *
 * `autoReverseFailedTransfer` writes no SQL of its own: it composes `flagTransferForRefund` and
 * `approveTransferRefund` so it inherits their guarantees rather than duplicating them. That design
 * is only sound if the composition actually holds end to end — the flag has to reach `REQUESTED`
 * with a NULL requester, the approval has to accept exactly that state, the credit has to be
 * exactly-once at the INDEX, and the customer's `pending` statement line has to settle. Every one of
 * those is a property of Postgres and of two functions interacting, and none of them can be
 * established by reading source text.
 *
 * PGlite is real Postgres compiled to WASM in-process, the same harness `refund-exactly-once` uses
 * for the same reason.
 *
 * ## What is deliberately NOT changed, and is asserted to be unchanged
 *
 * The human approval queue still exists and is still the only route for an outcome nobody can
 * prove. The last describe block is the important one in this file: it pins that a refund a PERSON
 * requested can never be auto-approved, so this path cannot be used to launder around the
 * approver-≠-requester rule that #501 added.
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

const { storage, SYSTEM_REVERSAL_ACTOR } = await import("../storage");

const USER = "user-autorev-1";

beforeAll(async () => {
  /*
   * DDL mirrors the drizzle models column for column, including columns this file asserts nothing
   * about. Drizzle SELECTs every column in the model, so one missing here fails every query in the
   * file with "column does not exist" — which has cost this repo a debugging session more than once.
   *
   * SQL comments only inside this template literal. A backtick here terminates the string.
   */
  await client.exec(`
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(10,2), available_balance_after numeric(10,2),
      type text NOT NULL, direction text, status text NOT NULL, note text,
      created_at timestamp NOT NULL DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text,
      meter_token text, meter_token_at timestamp
    );
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY, user_id text NOT NULL, wallet_id integer NOT NULL,
      amount numeric(10,2) NOT NULL, fee numeric(10,2) NOT NULL DEFAULT 0,
      recipient_bank_code text, recipient_bank_name text,
      recipient_account_number text, recipient_account_name text, narration text,
      status text NOT NULL DEFAULT 'pending',
      gateway_reference text, public_reference text,
      refund_transaction_id integer, refund_status text, refund_reason text,
      refund_requested_by varchar, refund_requested_at timestamp,
      refund_actioned_by varchar, refund_actioned_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE notifications (
      id serial PRIMARY KEY, user_id text NOT NULL,
      title text NOT NULL, body text NOT NULL,
      type text NOT NULL DEFAULT 'info', is_read boolean NOT NULL DEFAULT false,
      category varchar(16), icon_type varchar(24), short_summary text, image_url text,
      action_type varchar(16), action_target text, action_label varchar(48),
      broadcast_id varchar(64), created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE push_outbox (
      id serial PRIMARY KEY, dedupe_key text NOT NULL, user_id varchar NOT NULL,
      title text NOT NULL, body text NOT NULL,
      data jsonb NOT NULL DEFAULT '{}', image_url text,
      channel_id varchar(32) NOT NULL DEFAULT 'general',
      status varchar(16) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_error text, created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX idx_push_outbox_dedupe ON push_outbox (dedupe_key);
    CREATE UNIQUE INDEX uniq_transfer_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'XFER-REFUND-%';
    CREATE UNIQUE INDEX bank_transfers_refund_txn_key
      ON bank_transfers (refund_transaction_id)
      WHERE refund_transaction_id IS NOT NULL;
  `);
});

beforeEach(async () => {
  await client.exec(
    "DELETE FROM push_outbox; DELETE FROM notifications; DELETE FROM transactions; DELETE FROM bank_transfers; DELETE FROM wallets;",
  );
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE bank_transfers_id_seq RESTART WITH 1;");
});

afterAll(async () => {
  await client.close();
});

/**
 * The state the transfer route leaves behind: the wallet already debited, a `pending` transfer, and
 * a `pending` ledger line carrying the deterministic `PP-XFER-<id>` reference.
 *
 * `balance` is the balance AFTER the debit, because that is the situation being recovered from.
 */
async function seedDebitedPendingTransfer(opts: {
  balance: string;
  amount: string;
  fee: string;
}) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
    [USER, opts.balance],
  );
  const walletId = w.rows[0]!.id;

  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number, status)
     VALUES ($1, $2, $3, $4, 'ADAEZE OKONKWO', '0123456789', 'pending') RETURNING id`,
    [USER, walletId, opts.amount, opts.fee],
  );
  const transferId = t.rows[0]!.id;

  const total = (Number(opts.amount) + Number(opts.fee)).toFixed(2);
  await client.query(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, direction, note, gateway_transaction_reference)
     VALUES ($1, $2, 'bank_transfer', 'pending', 'DEBIT', 'Transfer', $3)`,
    [walletId, total, `PP-XFER-${transferId}`],
  );

  return { walletId, transferId, total };
}

const transferRow = async (id: number) => {
  const r = await client.query<{
    status: string;
    refund_status: string | null;
    refund_reason: string | null;
    refund_requested_by: string | null;
    refund_actioned_by: string | null;
    refund_transaction_id: number | null;
  }>(
    `SELECT status, refund_status, refund_reason, refund_requested_by, refund_actioned_by,
            refund_transaction_id FROM bank_transfers WHERE id = $1`,
    [id],
  );
  return r.rows[0]!;
};

const balanceOf = async (walletId: number) => {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
  return r.rows[0]!.balance;
};

const reversalCreditsFor = async (transferId: number) => {
  const r = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM transactions WHERE gateway_transaction_reference = $1`,
    [`XFER-REFUND-${transferId}`],
  );
  return Number(r.rows[0]!.n);
};

const ledgerStatusFor = async (transferId: number) => {
  const r = await client.query<{ status: string }>(
    `SELECT status FROM transactions
      WHERE gateway_transaction_reference = $1 AND type = 'bank_transfer'`,
    [`PP-XFER-${transferId}`],
  );
  return r.rows[0]?.status;
};

describe("the money comes back without a human", () => {
  it("credits amount + fee and settles every row in one call", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "500.00",
      amount: "2000.00",
      fee: "50.00",
    });

    const outcome = await storage.autoReverseFailedTransfer(
      transferId,
      "The provider rejected the payout at dispatch with a confirmed FAILED response.",
    );

    /*
     * The FEE comes back too. A customer charged ₦50 to move money that never moved is owed the
     * ₦50 as well, and `approveTransferRefund` was already computing amount + fee — this asserts the
     * automatic path did not quietly pick a different figure.
     */
    expect(outcome).toEqual({ returned: 2050 });
    expect(await balanceOf(walletId)).toBe("2550.00");

    const row = await transferRow(transferId);
    expect(row.status).toBe("failed");
    expect(row.refund_status).toBe("REFUNDED");
    expect(row.refund_transaction_id).not.toBeNull();

    /*
     * The customer's own statement line must stop saying `pending`. A statement asserting a pending
     * debit for a transfer that has already been reversed is not a lesser truth, it is a different
     * claim — and it is the version the customer reads.
     */
    expect(await ledgerStatusFor(transferId)).toBe("failed");
  });

  it("records the system as the actor and NOBODY as the requester", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "100.00",
      fee: "0.00",
    });

    await storage.autoReverseFailedTransfer(transferId, "No provider configured.");
    const row = await transferRow(transferId);

    /*
     * These two columns carry the whole audit story of an automatic return, and they must differ.
     *
     * `refund_requested_by` stays NULL because `approveTransferRefund` reads it to enforce
     * approver ≠ requester and treats NULL as "no human to separate from". Writing the sentinel into
     * BOTH columns would make them equal and trip a self-approval check that exists to constrain
     * people, not processes — so this pair is asserted rather than assumed.
     */
    expect(row.refund_requested_by).toBeNull();
    expect(row.refund_actioned_by).toBe(SYSTEM_REVERSAL_ACTOR);
    expect(SYSTEM_REVERSAL_ACTOR).toMatch(/^system:/);
  });

  it("keeps the evidence, not just the verdict", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "100.00",
      fee: "0.00",
    });

    await storage.autoReverseFailedTransfer(
      transferId,
      "The provider refused the request before it created a transaction. Confirmed by a status " +
        "query: 9PSB responseCode 43: Transaction not found. No money left PulsePay.",
    );

    /*
     * This sentence is what somebody reads when asked why money was returned with no human
     * involved. "It failed" is not an answer; the provider's own code is.
     */
    const row = await transferRow(transferId);
    expect(row.refund_reason).toContain("responseCode 43");
    expect(row.refund_reason).toContain("No money left PulsePay");
  });

  it("tells the customer, once", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "300.00",
      fee: "25.00",
    });

    await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");

    const notes = await client.query<{ title: string; body: string }>(
      `SELECT title, body FROM notifications ORDER BY id`,
    );
    expect(notes.rows).toHaveLength(1);
    expect(notes.rows[0]!.body).toContain("325.00");

    const push = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM push_outbox`);
    expect(Number(push.rows[0]!.n)).toBe(1);
  });
});

describe("it cannot pay twice", () => {
  it("returns the money once however many times it is called", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "1000.00",
      fee: "50.00",
    });

    const first = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");
    const second = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED again.");
    const third = await storage.autoReverseFailedTransfer(transferId, "And again.");

    expect(first).toEqual({ returned: 1050 });
    /*
     * `null`, not `{ queuedForAdmin: true }`. The second call is stopped by
     * `flagTransferForRefund`'s `status = 'pending'` guard before it ever reaches the credit — the
     * transfer is `failed` by then. Distinguishing these two answers matters: `null` means "nothing
     * to do", and `queuedForAdmin` means "a human must finish this". Collapsing them would either
     * page an operator on every redundant reconciler pass or hide a genuinely stuck reversal.
     */
    expect(second).toBeNull();
    expect(third).toBeNull();

    expect(await balanceOf(walletId)).toBe("1050.00");
    expect(await reversalCreditsFor(transferId)).toBe(1);
  });

  it("cannot be used to reverse a transfer that actually completed", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "700.00",
      fee: "0.00",
    });
    await client.query(`UPDATE bank_transfers SET status = 'completed' WHERE id = $1`, [transferId]);

    const outcome = await storage.autoReverseFailedTransfer(transferId, "Mistaken call.");

    /*
     * The single most damaging thing this function could do is hand back money for a payout that
     * DID leave. The guard is `flagTransferForRefund` refusing anything that is not `pending`, and
     * it is asserted here rather than trusted because every caller of this function is a cron or a
     * catch block, where the transfer's real state is a guess.
     */
    expect(outcome).toBeNull();
    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await reversalCreditsFor(transferId)).toBe(0);
    expect((await transferRow(transferId)).status).toBe("completed");
  });

  it("never throws, because an escaping error would free the idempotency key", async () => {
    /*
     * ── A DOUBLE-DEBIT GUARD, NOT DEFENSIVE TIDINESS ──────────────────────────────
     *
     * The transfer route runs under `withIdempotency`, whose catch DELETES the idempotency row for
     * any error that is not `MoneyMayHaveMovedError` — "nothing moved: free the key so the customer
     * can fix their input and retry". Two things make that lethal here: the wallet was already
     * debited in a committed transaction before dispatch was ever attempted, and
     * `MoneyMayHaveMovedError` has no production throw site, so the parking branch never runs.
     *
     * An exception escaping this function would therefore release the key, the client would retry,
     * and the retry would debit the customer a SECOND time on top of an unreversed first debit —
     * strictly worse than the bug this feature fixes.
     *
     * Provoked with a transfer id that does not exist, which makes the inner select find nothing.
     * The observable contract is: it resolves, and it does not reject.
     */
    await expect(storage.autoReverseFailedTransfer(999_999, "no such transfer")).resolves.not.toThrow;
    await expect(storage.autoReverseFailedTransfer(999_999, "no such transfer")).resolves.toBeNull();

    /*
     * And with the table itself broken, which is the real shape of the risk — a dropped connection
     * or a failed transaction between the flag and the credit, rather than a missing row.
     */
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "100.00",
      fee: "0.00",
    });
    await client.exec("ALTER TABLE wallets RENAME TO wallets_hidden;");
    let outcome: unknown;
    try {
      outcome = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");
    } finally {
      await client.exec("ALTER TABLE wallets_hidden RENAME TO wallets;");
    }

    /*
     * Conservative on purpose. The flag committed but the credit could not, so a human is reported
     * as needed even though the reconciler may get there first. Over-reporting an unresolved
     * reversal is recoverable; under-reporting one leaves a customer out of pocket with nobody
     * looking.
     */
    expect(outcome).toEqual({ queuedForAdmin: true });
    expect(await reversalCreditsFor(transferId)).toBe(0);
  });

  it("survives the unique index having already taken the credit", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "400.00",
      fee: "0.00",
    });

    /*
     * A credit already carrying this transfer's reversal reference, with the transfer still
     * `pending` — the shape a crash between the credit and the status update leaves behind. The
     * flag will succeed and the credit insert must then be refused by `uniq_transfer_refund_ref`.
     *
     * The property under test is that the refusal is handled as an ANSWER: no second credit, no
     * balance movement, no exception escaping into a cron loop, and a return value that tells the
     * caller a human is needed.
     */
    await client.query(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, direction, note, gateway_transaction_reference)
       VALUES ($1, '400.00', 'reversal', 'completed', 'CREDIT', 'earlier credit', $2)`,
      [walletId, `XFER-REFUND-${transferId}`],
    );

    const outcome = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");

    expect(outcome).toEqual({ queuedForAdmin: true });
    expect(await reversalCreditsFor(transferId)).toBe(1);
    expect(await balanceOf(walletId)).toBe("0.00");

    // Left in the queue with its reason, which is the recoverable state.
    const row = await transferRow(transferId);
    expect(row.refund_status).toBe("REQUESTED");
    expect(row.refund_reason).toContain("Confirmed FAILED");
  });
});

describe("the human approval queue is still the only route for a human request", () => {
  it("never auto-approves a refund a PERSON asked for", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "900.00",
      fee: "0.00",
    });

    // An admin requests the refund the ordinary way.
    const flagged = await storage.flagTransferForRefund(
      transferId,
      "Customer says the beneficiary never received it.",
      "admin-alice",
    );
    expect(flagged).toEqual({ flagged: true });

    /*
     * ── THE PROPERTY THIS WHOLE FILE EXISTS TO PROTECT ────────────────────────────
     *
     * If `autoReverseFailedTransfer` could act here, it would be a hole straight through the
     * approver-≠-requester rule: any admin could request a refund and then trigger a reconciler
     * pass to approve it on their behalf, with `refund_actioned_by` reading "system" so the audit
     * trail would not even show who benefited.
     *
     * It cannot, and the reason is structural rather than a second check bolted on: the transfer is
     * no longer `pending`, so `flagTransferForRefund` returns `null` and the function stops before
     * the approval. That is why it only ever approves the flag it created itself.
     */
    const outcome = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");
    expect(outcome).toBeNull();

    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await reversalCreditsFor(transferId)).toBe(0);

    // The admin's request is intact and still awaiting a SECOND human.
    const row = await transferRow(transferId);
    expect(row.refund_status).toBe("REQUESTED");
    expect(row.refund_requested_by).toBe("admin-alice");
    expect(row.refund_actioned_by).toBeNull();
  });

  it("still refuses self-approval by the admin who asked", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "900.00",
      fee: "0.00",
    });
    await storage.flagTransferForRefund(transferId, "Requested by Alice.", "admin-alice");

    /*
     * Asserted in this file, not just in `refund-authorization.db.test.ts`, because the change under
     * review introduced a new caller of `approveTransferRefund`. A regression that loosened the rule
     * to make the automatic path work would leave that file's test passing only if it had happened
     * to be written against a different code path — so the rule is re-checked next to the feature
     * that could break it.
     */
    await expect(storage.approveTransferRefund(transferId, "admin-alice")).rejects.toThrow(
      "REFUND_SELF_APPROVAL",
    );

    // A different admin may still approve it.
    await expect(storage.approveTransferRefund(transferId, "admin-bob")).resolves.toEqual({
      refunded: 900,
    });
  });
});
