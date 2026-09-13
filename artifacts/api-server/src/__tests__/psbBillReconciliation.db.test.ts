/**
 * The 9PSB reconciler must escalate an unresolved vend, never refund it.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this file exists at all
 *
 * `vtpass-bills.db.test.ts` holds this guarantee for the fallback provider. Nothing held it for the
 * PRIMARY one. `psb-bills.ts` had no database-level test of `reconcilePendingBills` — the psb suites
 * either stub the database entirely (`psbSlowVendIsSuccess`) or audit the source text
 * (`refund-guard`) — so the branch that decided what happens to a customer's money when 9PSB goes
 * quiet was the least covered money path in the bill pipeline, on the provider that serves the most
 * traffic.
 *
 * That gap is how the thirty-minute blind refund survived. It was written, reviewed, and shipped, and
 * no test ever executed it.
 *
 * ## The rule
 *
 *   provider says SUCCESS  → complete the row.
 *   provider says FAILED   → refund now. A stated verdict is evidence.
 *   provider says NOTHING  → requery, and past the deadline flag it for a human.
 *                            NEVER refund. NEVER complete.
 *
 * The third case is the one that costs money in both directions, and the measured reason it must not
 * refund is specific: a 9PSB vend takes 18-45 seconds against the live sandbox and SUCCEEDS. A vend
 * we stopped waiting for may well have been delivered, so "we never heard back" is not evidence of
 * anything except our own patience running out.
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

/** 9PSB's status endpoints, stubbed. Everything else in the VAS client is unused by the reconciler. */
const getTopupStatus = vi.fn();
const getBillsPaymentStatus = vi.fn();

vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  vasSandboxMode: () => true,
  toPsbNetworkName: (n: string) => n.trim().toUpperCase(),
  purchaseAirtime: vi.fn(),
  purchaseData: vi.fn(),
  getTopupStatus: (...a: unknown[]) => getTopupStatus(...(a as [])),
  getBillerFields: vi.fn(),
  validateBillerInputs: vi.fn(),
  initiateBillsPayment: vi.fn(),
  getBillsPaymentStatus: (...a: unknown[]) => getBillsPaymentStatus(...(a as [])),
  isVasTimeout: () => false,
  isVasDefinitiveFailure: () => false,
  isVasProviderFault: () => false,
  vasResponseCode: () => "",
  psbVasDebitAccountConfigured: true,
}));

const { reconcilePendingBills } = await import("../psb-bills.js");
const { RECONCILIATION_COLUMNS_SQL, RECONCILIATION_INDEX_SQL } = await import(
  "../migrate_reconciliation"
);

beforeAll(async () => {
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
      meter_token                   text,
      meter_token_at                timestamp
    );
    /* The refund guarantee IS this index, so it is real here rather than mocked. */
    CREATE UNIQUE INDEX uniq_bill_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'REFUND-%';
    CREATE TABLE platform_revenue (
      id             serial PRIMARY KEY,
      type           text NOT NULL,
      amount         numeric(10,2) NOT NULL,
      wholesale_cost numeric(10,2),
      net_margin     numeric(10,2),
      reference_id   text,
      description    text,
      created_at     timestamp DEFAULT now()
    );
  `);
  // The columns under test come from the migration itself, not from a copy of it.
  for (const stmt of RECONCILIATION_COLUMNS_SQL) await client.exec(stmt);
  await client.exec(RECONCILIATION_INDEX_SQL);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  getTopupStatus.mockReset();
  getBillsPaymentStatus.mockReset();
  await client.exec(`
    DELETE FROM platform_revenue; DELETE FROM transactions; DELETE FROM wallets;
    ALTER SEQUENCE transactions_id_seq RESTART WITH 1;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
  `);
});

/** A bill already debited and parked as `processing`, which is how the route leaves an unconfirmed vend. */
async function seedProcessing(opts: { minutesOld: number; balance?: string; type?: string }) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u-1', $1) RETURNING id`,
    [opts.balance ?? "500.00"],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, direction, note, bill_provider, created_at)
     VALUES ($1, '100.00', $2, 'processing', 'DEBIT', 'Airtime', 'psb',
             now() - ($3 || ' minutes')::interval)
     RETURNING id`,
    [walletId, opts.type ?? "airtime", String(opts.minutesOld)],
  );
  return { walletId, txId: t.rows[0]!.id };
}

const rowOf = async (txId: number) =>
  (
    await client.query<{
      status: string;
      reconciliation_status: string | null;
      reconciliation_note: string | null;
      provider_status: string | null;
      last_requery_at: string | null;
      requery_attempts: number;
    }>(
      `SELECT status, reconciliation_status, reconciliation_note, provider_status,
              last_requery_at, requery_attempts
         FROM transactions WHERE id = $1`,
      [txId],
    )
  ).rows[0]!;

const balanceOf = async (walletId: number) =>
  (await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]))
    .rows[0]!.balance;

const refundRows = async (txId: number) =>
  (
    await client.query(`SELECT id FROM transactions WHERE gateway_transaction_reference = $1`, [
      `REFUND-${txId}`,
    ])
  ).rows;

/**
 * Pretend the requery backoff has elapsed, by backdating the row's own `last_requery_at`.
 *
 * Backdating the DATA rather than faking the clock: the reconciler reads this column and nothing
 * else to decide whether a row is due, so this exercises the real predicate. Faking timers would
 * also have to fake `now()` inside PGlite, which the row's other timestamps depend on.
 *
 * Seven hours clears every step of the schedule including the six-hour ceiling, so a test does not
 * have to know which step the row is on.
 */
async function waitOutBackoff(txId: number): Promise<void> {
  await client.query(
    `UPDATE transactions SET last_requery_at = last_requery_at - interval '7 hours' WHERE id = $1`,
    [txId],
  );
}

// ══════════════════════════════════════════════════════════════════════════════

describe("a stated verdict is acted on", () => {
  it("completes a vend 9PSB confirms", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("completed");
    // A completion is not a reconciliation problem.
    expect(row.reconciliation_status).toBeNull();
    // And the customer keeps paying for what they received.
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("refunds a vend 9PSB says failed, immediately", async () => {
    /*
     * The half a careless reading of this change would break. Refusing to refund on SILENCE must not
     * become refusing to refund at all — when the provider states a failure there is nothing for a
     * human to establish, and making the customer wait would be a choice, and the wrong one.
     */
    const { walletId, txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "failed" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("600.00");
    expect(await refundRows(txId)).toHaveLength(1);
    expect(row.reconciliation_status).toBeNull();
  });

  it("refunds a stated failure even after the deadline has passed", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 90 });
    getTopupStatus.mockResolvedValue({ status: "failed" });

    await reconcilePendingBills();

    expect((await rowOf(txId)).status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("600.00");
  });
});

describe("silence is not a verdict", () => {
  it("leaves an unresolved row alone while it is within the deadline", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(row.reconciliation_status).toBeNull();
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
  });

  it("escalates past the deadline WITHOUT refunding", async () => {
    /*
     * ── THE RULE THIS FILE EXISTS FOR ────────────────────────────────────────
     *
     * The previous behaviour, on any sandbox host, was to mark this row `refunded` and credit the
     * wallet — justified as "nothing was really vended". Measurement disproved that: 9PSB sandbox
     * vends take 18-45 seconds and succeed. So the customer could keep the airtime AND get their
     * money back, our float would have paid for it, and no record anywhere would say the two
     * disagreed.
     */
    const { walletId, txId } = await seedProcessing({ minutesOld: 90, balance: "500.00" });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
    expect(row.reconciliation_status).toBe("REQUIRED");
    expect(row.reconciliation_note).toMatch(/confirm with 9PSB before refunding/i);
  });

  it("escalates rather than refunds when 9PSB has no record of the reference", async () => {
    /*
     * `404` for an unknown reference is the sandbox's answer for a vend it never registered — and
     * also its answer while a vend is still settling. "No record" is not "did not happen", so it may
     * not be read as a failure.
     */
    const { walletId, txId } = await seedProcessing({ minutesOld: 90 });
    getTopupStatus.mockResolvedValue({ status: "404" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(row.reconciliation_status).toBe("REQUIRED");
  });

  it("uses the bills endpoint for electricity and cable, and escalates those too", async () => {
    /*
     * Topups and bill payments are different 9PSB endpoints, so the escalation has to be reached from
     * both. Cable is the slowest product measured (44.72s) and therefore the most likely to time out
     * and land here.
     */
    const { walletId, txId } = await seedProcessing({ minutesOld: 90, type: "cable" });
    getBillsPaymentStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    expect(getTopupStatus).not.toHaveBeenCalled();
    expect(getBillsPaymentStatus).toHaveBeenCalledTimes(1);
    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(row.reconciliation_status).toBe("REQUIRED");
    expect(await balanceOf(walletId)).toBe("500.00");
  });
});

describe("requery bookkeeping", () => {
  it("records the attempt and the provider's own words, before interpreting them", async () => {
    const { txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(Number(row.requery_attempts)).toBe(1);
    expect(row.last_requery_at).toBeTruthy();
    // Verbatim, not our interpretation of it. That distinction is the point of the column.
    expect(row.provider_status).toBe("pending");
  });

  it("does NOT requery again on the very next sweep", async () => {
    /*
     * The backoff, observed through the reconciler rather than asserted on the pure function
     * (`requeryBackoff.test.ts` does that). Before it existed, an unresolvable row was requeried on
     * every sweep for ever — six calls an hour spent on the row least likely to change, and a
     * `requery_attempts` counter that measured a timer rather than effort.
     */
    const { txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();
    await reconcilePendingBills();
    await reconcilePendingBills();

    expect(getTopupStatus).toHaveBeenCalledTimes(1);
    expect(Number((await rowOf(txId)).requery_attempts)).toBe(1);
  });

  it("keeps counting once the backoff has elapsed, so 'are we still trying?' has an answer", async () => {
    const { txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();
    await waitOutBackoff(txId);
    await reconcilePendingBills();
    await waitOutBackoff(txId);
    await reconcilePendingBills();

    expect(Number((await rowOf(txId)).requery_attempts)).toBe(3);
  });

  it("never stops asking, however long a row has been stuck", async () => {
    /*
     * The schedule is capped, not terminal. A row asked about forty times is still asked again once
     * its (now six-hourly) interval passes — because a provider that corrects its records on the
     * third day should still be heard, and the alternative is silently deciding we never will.
     */
    const { txId } = await seedProcessing({ minutesOld: 90 });
    await client.query(
      `UPDATE transactions SET requery_attempts = 40, last_requery_at = now() - interval '7 hours' WHERE id = $1`,
      [txId],
    );
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    expect(getTopupStatus).toHaveBeenCalledTimes(1);
    expect((await rowOf(txId)).status).toBe("completed");
  });

  it("does not overwrite the first diagnosis when it re-flags", async () => {
    /*
     * Idempotent by construction: the flag is a conditional claim, so the note stays the diagnosis
     * written closest to the event rather than whatever the most recent pass happened to see.
     */
    const { walletId, txId } = await seedProcessing({ minutesOld: 90 });
    getTopupStatus.mockResolvedValue({ status: "pending" });
    await reconcilePendingBills();
    const first = await rowOf(txId);

    getTopupStatus.mockResolvedValue({ status: "404" });
    await waitOutBackoff(txId);
    await reconcilePendingBills();
    const second = await rowOf(txId);

    expect(second.reconciliation_note).toBe(first.reconciliation_note);
    // The provider's latest word still moves — that is current evidence, not a diagnosis.
    expect(second.provider_status).toBe("404");
    // And under no circumstances does a second pass release the money.
    expect(second.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
  });
});

describe("scope", () => {
  it("does not touch a row another provider has claimed", async () => {
    /*
     * A VTpass reference cannot be recomputed, so requerying one against 9PSB would ask about a
     * transaction 9PSB has never heard of — and a "not found" answer on somebody else's row must
     * never reach any resolution branch.
     */
    const { walletId, txId } = await seedProcessing({ minutesOld: 90 });
    await client.query(`UPDATE transactions SET bill_provider = 'vtpass' WHERE id = $1`, [txId]);

    await reconcilePendingBills();

    expect(getTopupStatus).not.toHaveBeenCalled();
    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(row.reconciliation_status).toBeNull();
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("still reconciles legacy rows written before bill_provider existed", async () => {
    /*
     * NULL is deliberately included in the sweep. Excluding it would orphan every pending bill older
     * than that column — money left in limbo to fix a cosmetic inefficiency.
     */
    const { txId } = await seedProcessing({ minutesOld: 5 });
    await client.query(`UPDATE transactions SET bill_provider = NULL WHERE id = $1`, [txId]);
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    expect((await rowOf(txId)).status).toBe("completed");
  });

  it("does not sweep a row younger than the floor", async () => {
    await seedProcessing({ minutesOld: 1 });
    await reconcilePendingBills();
    expect(getTopupStatus).not.toHaveBeenCalled();
  });
});
