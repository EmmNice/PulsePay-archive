/**
 * The ₦2,998 reversal: what it may pay, and why it cannot pay it twice.
 *
 * ## Why the pure function gets most of the attention
 *
 * `computeUnbackedRefund` decides how much customer money moves. Nothing else in the card code
 * has that property, so every branch of it is driven directly with the real incident's figures
 * rather than through a route.
 *
 * THE REAL CARD, `card_nHfPo6M13UmSuaT7hR8f` (production, captured 2026-09-09):
 *
 *   card_transactions          wallet transactions
 *   10  FEE    −2500           116  DEBIT   2500   issuance fee
 *   11  CREDIT     1  ref_7kc… 150  DEBIT   2000   fund
 *   28  CREDIT  2000  ref NULL 151  CREDIT  2000   withdraw
 *   29  DEBIT   2000  ref NULL 152  CREDIT     2   withdraw
 *   30  DEBIT      2  ref NULL 153  DEBIT   2000   fund
 *   31  CREDIT  2000  ref NULL 154  DEBIT   1000   fund
 *   32  CREDIT  1000  ref NULL
 *
 *   card ledger route:  (2000+2000+1000) − (2000+2) = 2998
 *   wallet route:       (2000+2000+1000) − (2000+2) = 2998
 *
 * Row 11 is EXCLUDED because it carries `ref_7kcASUy5w6Pzhu9yngx7` — the issuer really does hold
 * that ₦1, and `total_funded: 1` at the provider confirms it. The FEE row is excluded because
 * the fee bought an issued, active card.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const securityEvents: Array<{ type: string; details?: string }> = [];
vi.mock("../../securityTelemetry", () => ({
  async logSecurityEvent(type: string, meta: { details?: string }) {
    securityEvents.push({ type, details: meta?.details });
  },
}));

const { computeUnbackedRefund, executeApprovedReversal, proposeReversal } = await import(
  "../ledgerReversal.js"
);

const CARD = "card_nHfPo6M13UmSuaT7hR8f";
const USER = "user-godson";

/** The production ledger, as captured. `ref` null means the issuer was never told. */
const REAL_LEDGER = [
  { id: 10, type: "FEE", amount: -2500, status: "SUCCESS", providerRef: null, reversedAt: null },
  { id: 11, type: "CREDIT", amount: 1, status: "SUCCESS", providerRef: "ref_7kcASUy5w6Pzhu9yngx7", reversedAt: null },
  { id: 28, type: "CREDIT", amount: 2000, status: "SUCCESS", providerRef: null, reversedAt: null },
  { id: 29, type: "DEBIT", amount: 2000, status: "SUCCESS", providerRef: null, reversedAt: null },
  { id: 30, type: "DEBIT", amount: 2, status: "SUCCESS", providerRef: null, reversedAt: null },
  { id: 31, type: "CREDIT", amount: 2000, status: "SUCCESS", providerRef: null, reversedAt: null },
  { id: 32, type: "CREDIT", amount: 1000, status: "SUCCESS", providerRef: null, reversedAt: null },
];
const REAL_WALLET = [
  { id: 116, type: "card_issuance_fee", amount: 2500, status: "completed" },
  { id: 150, type: "card_funding", amount: 2000, status: "completed" },
  { id: 151, type: "card_withdrawal", amount: 2000, status: "completed" },
  { id: 152, type: "card_withdrawal", amount: 2, status: "completed" },
  { id: 153, type: "card_funding", amount: 2000, status: "completed" },
  { id: 154, type: "card_funding", amount: 1000, status: "completed" },
];

describe("computeUnbackedRefund on the real incident", () => {
  it("derives ₦2,998 from the card ledger", () => {
    const basis = computeUnbackedRefund({ ledger: REAL_LEDGER, wallet: REAL_WALLET });
    expect(basis.fromCardLedger).toBe(2998);
  });

  it("derives ₦2,998 independently from the wallet ledger", () => {
    const basis = computeUnbackedRefund({ ledger: REAL_LEDGER, wallet: REAL_WALLET });
    expect(basis.fromWalletLedger).toBe(2998);
  });

  it("agrees, and therefore offers ₦2,998", () => {
    const basis = computeUnbackedRefund({ ledger: REAL_LEDGER, wallet: REAL_WALLET });
    expect(basis.routesAgree).toBe(true);
    expect(basis.refundable).toBe(2998);
  });

  it("excludes the ₦1 the issuer really holds, because that row has a provider reference", () => {
    /*
     * The whole discrimination in one assertion. If `provider_ref` were ignored the figure would
     * be ₦2,999 and PulsePay would refund a naira the issuer is genuinely holding.
     */
    const basis = computeUnbackedRefund({ ledger: REAL_LEDGER, wallet: REAL_WALLET });
    expect(basis.cardTransactionIds).not.toContain(11);
    expect(basis.cardTransactionIds).toEqual([28, 29, 30, 31, 32]);
  });

  it("excludes the ₦2,500 issuance fee, which bought an active card", () => {
    const basis = computeUnbackedRefund({ ledger: REAL_LEDGER, wallet: REAL_WALLET });
    expect(basis.cardTransactionIds).not.toContain(10);
    expect(basis.refundable).toBe(2998);
  });

  it("counts nothing twice when a row is already reversed", () => {
    const half = REAL_LEDGER.map((r) =>
      r.id === 32 ? { ...r, reversedAt: new Date("2026-09-10T00:00:00Z") } : r,
    );
    // ₦1,000 already dealt with, so ₦1,998 of card-ledger exposure remains.
    expect(computeUnbackedRefund({ ledger: half, wallet: REAL_WALLET }).fromCardLedger).toBe(1998);
  });

  it("ignores FAILED rows, which never moved anything", () => {
    const withFailures = [
      ...REAL_LEDGER,
      { id: 40, type: "CREDIT", amount: 9999, status: "FAILED", providerRef: null, reversedAt: null },
    ];
    expect(computeUnbackedRefund({ ledger: withFailures, wallet: REAL_WALLET }).fromCardLedger).toBe(2998);
  });

  it("refuses to offer anything when the two routes disagree", () => {
    /*
     * A disagreement means one of the two ledgers is not describing what this code thinks it is.
     * The safe answer is to stop, not to quietly settle on the smaller number — so `routesAgree`
     * is false and execution refuses on it.
     */
    const basis = computeUnbackedRefund({
      ledger: REAL_LEDGER,
      wallet: [...REAL_WALLET, { id: 200, type: "card_funding", amount: 5000, status: "completed" }],
    });
    expect(basis.routesAgree).toBe(false);
    expect(basis.explanation).toContain("DISAGREE");
  });

  it("never returns a negative figure, however the ledger reads", () => {
    /*
     * More withdrawn than unbackedly funded would mean the customer is ahead. There is nothing to
     * refund, and a negative return value is one sign-flip away from being a DEBIT.
     */
    const overdrawn = [
      { id: 1, type: "CREDIT", amount: 100, status: "SUCCESS", providerRef: null, reversedAt: null },
      { id: 2, type: "DEBIT", amount: 900, status: "SUCCESS", providerRef: null, reversedAt: null },
    ];
    const basis = computeUnbackedRefund({
      ledger: overdrawn,
      wallet: [
        { id: 1, type: "card_funding", amount: 100, status: "completed" },
        { id: 2, type: "card_withdrawal", amount: 900, status: "completed" },
      ],
    });
    expect(basis.refundable).toBe(0);
  });

  it("offers nothing for a card whose every movement reached the issuer", () => {
    const clean = [
      { id: 1, type: "CREDIT", amount: 1.41, status: "SUCCESS", providerRef: "ref_a", reversedAt: null },
      { id: 2, type: "DEBIT", amount: 1, status: "SUCCESS", providerRef: "ref_b", reversedAt: null },
    ];
    const basis = computeUnbackedRefund({ ledger: clean, wallet: [] });
    expect(basis.refundable).toBe(0);
    expect(basis.cardTransactionIds).toEqual([]);
  });
});

// ── The executor, against a real database ────────────────────────────────────

async function resetDb() {
  await client.exec(`
    DROP TABLE IF EXISTS card_ledger_reversals;
    DROP TABLE IF EXISTS card_transactions;
    DROP TABLE IF EXISTS transactions;
    DROP TABLE IF EXISTS wallets;
    DROP TABLE IF EXISTS virtual_cards;

    -- Every column the model declares. Drizzle SELECTs all of them, so a short table
    -- fails reads as well as writes — and a reversal that cannot read the card would
    -- fail in a way this suite is specifically here to rule out.
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY, user_id varchar NOT NULL, card_id text NOT NULL UNIQUE,
      masked_number text, expiry_month text, expiry_year text, card_type text DEFAULT 'VISA',
      currency text DEFAULT 'NGN',
      balance numeric(10,2) NOT NULL DEFAULT '0.00', name_on_card text,
      status text NOT NULL DEFAULT 'active',
      sync_status text NOT NULL DEFAULT 'CONFIRMED', sync_attempts integer NOT NULL DEFAULT 0,
      sync_last_error text, sync_next_retry_at timestamp, pending_operation text,
      freeze_reason text, frozen_by text, frozen_at timestamp,
      consecutive_declines integer NOT NULL DEFAULT 0, decline_review_required_at timestamp,
      nsf_day integer NOT NULL DEFAULT 0, last_maintenance_date timestamp,
      alerts_enabled boolean NOT NULL DEFAULT true,
      full_card_number_encrypted text, full_card_number text, card_cvv text, card_pin_hash text,
      online_payments_enabled boolean NOT NULL DEFAULT true,
      contactless_enabled boolean NOT NULL DEFAULT true,
      spending_limit_usd numeric(10,2), card_pin_attempts integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now(), archived_at timestamp,
      provider_status text, status_synced_at timestamp, balance_synced_at timestamp,
      provider text, updated_at timestamp DEFAULT now()
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id varchar NOT NULL,
      balance numeric(14,2) NOT NULL DEFAULT '0.00', currency text DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid, gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(14,2) NOT NULL,
      available_balance_before numeric(14,2), available_balance_after numeric(14,2),
      type text NOT NULL, direction text,
      status text NOT NULL DEFAULT 'completed', note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp, requery_attempts integer,
      provider_status text, reconciliation_note text,
      meter_token text, meter_token_at timestamp
    );
    CREATE TABLE card_transactions (
      id serial PRIMARY KEY, card_id text NOT NULL, user_id varchar NOT NULL,
      amount numeric(14,4) NOT NULL, currency text NOT NULL, type text NOT NULL,
      status text NOT NULL DEFAULT 'SUCCESS', description text, provider_ref text,
      provider_name text, provider_transaction_id text, provider_reference text, provider_event_type text,
      merchant_name text, merchant_key text, merchant_mcc text, merchant_mid text,
      merchant_city text, merchant_country text,
      provider_category text, is_recurring boolean NOT NULL DEFAULT FALSE, recurring_reason text,
      source_amount_ngn numeric(14,2), fx_rate numeric(14,4),
      fx_base_rate numeric(14,4), fx_markup_rate numeric(10,6), fx_spread_ngn numeric(14,2),
      funding_settled_at timestamp, funding_balance_applied_at timestamp,
      funding_balance_reversed_at timestamp,
      reversed_at timestamp, reversed_by text, created_at timestamp DEFAULT now()
    );
    -- The CHECK is the point: it is a database guarantee, not a code guard.
    CREATE TABLE card_ledger_reversals (
      id serial PRIMARY KEY, card_id text NOT NULL, user_id varchar NOT NULL,
      wallet_id integer, currency text NOT NULL, incident_ref text NOT NULL,
      reason text NOT NULL,
      refundable_amount numeric(14,2) NOT NULL, amount numeric(14,2) NOT NULL,
      from_card_ledger numeric(14,2) NOT NULL, from_wallet_ledger numeric(14,2) NOT NULL,
      routes_agree boolean NOT NULL, derivation text NOT NULL,
      related_card_transaction_ids text, related_wallet_transaction_ids text,
      status text NOT NULL DEFAULT 'PROPOSED', blocked_reason text,
      proposed_by varchar, proposed_at timestamp NOT NULL DEFAULT now(),
      approved_by varchar, approved_at timestamp,
      rejected_by varchar, rejected_at timestamp,
      executed_by varchar, executed_at timestamp,
      wallet_transaction_id integer, updated_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT card_ledger_reversals_amount_within_refundable
        CHECK (amount <= refundable_amount AND amount >= 0)
    );
    CREATE UNIQUE INDEX card_ledger_reversals_incident_ref_key
      ON card_ledger_reversals (incident_ref);

    INSERT INTO wallets (id, user_id, balance) VALUES (9, '${USER}', '3082.00');
    INSERT INTO virtual_cards (user_id, card_id, masked_number, currency, balance, provider)
      VALUES ('${USER}', '${CARD}', '506100******0296', 'NGN', '1.00', 'swerv');
    INSERT INTO card_transactions (id, card_id, user_id, amount, currency, type, status, provider_ref) VALUES
      (10, '${CARD}', '${USER}', '-2500', 'NGN', 'FEE',    'SUCCESS', NULL),
      (11, '${CARD}', '${USER}', '1',     'NGN', 'CREDIT', 'SUCCESS', 'ref_7kcASUy5w6Pzhu9yngx7'),
      (28, '${CARD}', '${USER}', '2000',  'NGN', 'CREDIT', 'SUCCESS', NULL),
      (29, '${CARD}', '${USER}', '2000',  'NGN', 'DEBIT',  'SUCCESS', NULL),
      (30, '${CARD}', '${USER}', '2',     'NGN', 'DEBIT',  'SUCCESS', NULL),
      (31, '${CARD}', '${USER}', '2000',  'NGN', 'CREDIT', 'SUCCESS', NULL),
      (32, '${CARD}', '${USER}', '1000',  'NGN', 'CREDIT', 'SUCCESS', NULL);
    INSERT INTO transactions (id, from_wallet_id, to_wallet_id, amount, type, direction, note) VALUES
      (150, 9, NULL, '2000', 'card_funding',    'DEBIT',  'Fund NGN card ···0296'),
      (151, NULL, 9, '2000', 'card_withdrawal', 'CREDIT', 'Withdraw from NGN card ···0296'),
      (152, NULL, 9, '2',    'card_withdrawal', 'CREDIT', 'Withdraw from NGN card ···0296'),
      (153, 9, NULL, '2000', 'card_funding',    'DEBIT',  'Fund NGN card ···0296'),
      (154, 9, NULL, '1000', 'card_funding',    'DEBIT',  'Fund NGN card ···0296');
    SELECT setval('card_transactions_id_seq', 100);
    SELECT setval('transactions_id_seq', 200);
  `);
}

const walletBalance = async (): Promise<number> => {
  const r = await client.query(`SELECT balance FROM wallets WHERE id = 9`);
  return Number((r.rows[0] as any).balance);
};
const reversalRow = async (id: number): Promise<any> =>
  (await client.query(`SELECT * FROM card_ledger_reversals WHERE id = ${id}`)).rows[0];

beforeEach(async () => {
  await resetDb();
  securityEvents.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("proposing moves no money", () => {
  it("records ₦2,998 as PROPOSED and leaves the wallet untouched", async () => {
    const before = await walletBalance();
    const proposal = await proposeReversal({
      cardId: CARD,
      incidentRef: "ngn-unbacked-2026-09-09",
      reason: "funding never reached the card issuer",
      proposedBy: "admin-1",
    });

    expect(proposal?.refundable).toBe(2998);
    expect(proposal?.blocked).toBeNull();
    expect(await walletBalance()).toBe(before);
    expect((await reversalRow(proposal!.id)).status).toBe("PROPOSED");
  });

  it("is idempotent — a second proposal for the same incident returns the first", async () => {
    const a = await proposeReversal({ cardId: CARD, incidentRef: "same", reason: "r", proposedBy: "admin-1" });
    const b = await proposeReversal({ cardId: CARD, incidentRef: "same", reason: "r", proposedBy: "admin-2" });
    expect(b?.id).toBe(a?.id);
    const all = await client.query(`SELECT count(*)::int AS n FROM card_ledger_reversals`);
    expect((all.rows[0] as any).n).toBe(1);
  });
});

describe("executing an approved reversal", () => {
  const approve = async (id: number) => {
    await client.exec(
      `UPDATE card_ledger_reversals SET status='APPROVED', approved_by='admin-1', approved_at=now() WHERE id=${id}`,
    );
  };
  const propose = async () =>
    (await proposeReversal({
      cardId: CARD,
      incidentRef: "ngn-unbacked-2026-09-09",
      reason: "funding never reached the card issuer",
      proposedBy: "admin-1",
    }))!.id;

  it("credits the wallet exactly once and links the credit to the reversal", async () => {
    const id = await propose();
    await approve(id);
    const outcome = await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("expected success");
    expect(outcome.credited).toBe(2998);
    expect(await walletBalance()).toBe(3082 + 2998);

    const credit = await client.query(
      `SELECT * FROM transactions WHERE id = ${outcome.walletTransactionId}`,
    );
    expect((credit.rows[0] as any).type).toBe("reversal");
    expect(String((credit.rows[0] as any).note)).toContain("ngn-unbacked-2026-09-09");
    expect((await reversalRow(id)).wallet_transaction_id).toBe(outcome.walletTransactionId);
  });

  it("CANNOT run twice — the second call is refused and pays nothing", async () => {
    const id = await propose();
    await approve(id);
    await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });
    const after = await walletBalance();

    const second = await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("a second execution must be refused");
    expect(second.code).toBe("NOT_APPROVED");
    expect(await walletBalance()).toBe(after);
  });

  it("is safe under concurrency — two simultaneous executions pay once", async () => {
    /*
     * The claim is `SET status='EXECUTING' WHERE status='APPROVED'`, so only one UPDATE can
     * match. This is the guarantee that a double-clicked admin button pays a customer once.
     */
    const id = await propose();
    await approve(id);
    const [a, b] = await Promise.all([
      executeApprovedReversal({ reversalId: id, executedBy: "admin-2" }),
      executeApprovedReversal({ reversalId: id, executedBy: "admin-3" }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(await walletBalance()).toBe(3082 + 2998);
  });

  it("stamps the reversed ledger rows and leaves the ₦1 row alone", async () => {
    const id = await propose();
    await approve(id);
    await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });

    const stamped = await client.query(
      `SELECT id FROM card_transactions WHERE reversed_at IS NOT NULL ORDER BY id`,
    );
    expect(stamped.rows.map((r: any) => r.id)).toEqual([28, 29, 30, 31, 32]);

    // The issuer-backed ₦1 and the fee are untouched, and NOTHING was deleted.
    const all = await client.query(`SELECT count(*)::int AS n FROM card_transactions`);
    expect((all.rows[0] as any).n).toBe(7);
  });

  it("does NOT touch virtual_cards.balance, which already agrees with the issuer", async () => {
    const id = await propose();
    await approve(id);
    await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });
    const card = await client.query(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD}'`);
    expect(Number((card.rows[0] as any).balance)).toBe(1);
  });

  it("REFUSES when the approved amount now exceeds what is refundable", async () => {
    /*
     * The approved figure is a ceiling, not an instruction. Here a withdrawal lands between
     * approval and execution, so less is owed than was approved — and the recomputation inside
     * the transaction catches it rather than overpaying.
     */
    const id = await propose();
    await approve(id);
    await client.exec(
      `INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, provider_ref)
       VALUES ('${CARD}', '${USER}', '1000', 'NGN', 'DEBIT', 'SUCCESS', NULL);
       INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, note)
       VALUES (NULL, 9, '1000', 'card_withdrawal', 'CREDIT', 'Withdraw from NGN card ···0296');`,
    );
    const before = await walletBalance();

    const outcome = await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected a refusal");
    expect(outcome.code).toBe("EXCEEDS_REFUNDABLE");
    expect(await walletBalance()).toBe(before);
    expect((await reversalRow(id)).status).toBe("BLOCKED");
  });

  it("REFUSES when the two ledgers no longer agree", async () => {
    const id = await propose();
    await approve(id);
    // A funding appears on the wallet side only — the ledgers now describe different things.
    await client.exec(
      `INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, note)
       VALUES (9, NULL, '7000', 'card_funding', 'DEBIT', 'Fund NGN card ···0296')`,
    );
    const before = await walletBalance();

    const outcome = await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected a refusal");
    expect(outcome.code).toBe("LEDGERS_DISAGREE");
    expect(await walletBalance()).toBe(before);
  });

  it("pays the right card when the wallet also funds a DIFFERENT card", async () => {
    /*
     * ── THE CASE EVERY OTHER TEST IN THIS FILE MISSED ────────────────────────
     *
     * Every fixture above puts one card on the wallet, so a query that forgot to filter by card
     * still produced the right answer. The real wallet funds two — a naira card and a dollar one
     * — and `executeApprovedReversal` recomputed the basis with the TYPE filter but no CARD
     * filter, summing the dollar card's ₦11,000 of fundings into a figure meant to describe the
     * naira card alone.
     *
     * OBSERVED IN PRODUCTION 2026-09-10: proposed at ₦2,998 by both routes, approved, then
     * declined at execution with LEDGERS_DISAGREE. Nothing was paid and nothing was stamped, so
     * the guard held — but the disagreement was manufactured by the duplicated query rather than
     * by the ledger.
     *
     * The fix is one shared predicate. This test is what stops it drifting apart again.
     */
    await client.exec(`
      INSERT INTO virtual_cards (user_id, card_id, masked_number, currency, balance, provider)
        VALUES ('${USER}', 'card_theUsdOne', '539983******6637', 'USD', '2.34', 'swerv');
      -- The dollar card's own movements, on the SAME wallet, with its own last four.
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, note) VALUES
        (9, NULL, '2000', 'card_funding',    'DEBIT',  'Fund USD card ···6637 — $1.41 at ₦1421.00/$'),
        (9, NULL, '2000', 'card_funding',    'DEBIT',  'Fund USD card ···6637 — $1.41 at ₦1421.00/$'),
        (NULL, 9, '2955', 'card_withdrawal', 'CREDIT', 'Withdraw from USD card ···6637');
    `);

    const id = await propose();
    const row = await reversalRow(id);
    // Still the naira card's figure, from both routes, despite the dollar card's rows existing.
    expect(Number(row.from_card_ledger)).toBe(2998);
    expect(Number(row.from_wallet_ledger)).toBe(2998);
    expect(row.routes_agree).toBe(true);

    await approve(id);
    const outcome = await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error(`expected success, got ${outcome.code}: ${outcome.message}`);
    expect(outcome.credited).toBe(2998);
    expect(await walletBalance()).toBe(3082 + 2998);

    // And the OTHER card's ledger is untouched — it had no rows, and gains none.
    const other = await client.query(
      `SELECT count(*)::int AS n FROM card_transactions WHERE card_id = 'card_theUsdOne'`,
    );
    expect((other.rows[0] as any).n).toBe(0);
  });

  it("refuses to execute something that was never approved", async () => {
    const id = await propose();
    const outcome = await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });
    expect(outcome.ok).toBe(false);
    expect(await walletBalance()).toBe(3082);
  });

  it("the database itself rejects an amount above the refundable ceiling", async () => {
    /*
     * Belt and braces: even if every code path were bypassed, `card_ledger_reversals` will not
     * store a row that pays more than the derivation allows.
     */
    await expect(
      client.exec(
        `INSERT INTO card_ledger_reversals
           (card_id, user_id, wallet_id, currency, incident_ref, reason, refundable_amount, amount,
            from_card_ledger, from_wallet_ledger, routes_agree, derivation)
         VALUES ('${CARD}', '${USER}', 9, 'NGN', 'cheeky', 'r', '2998', '9999', '2998', '2998', true, 'd')`,
      ),
    ).rejects.toThrow();
  });

  it("writes an auditable critical event naming the amount, the approver and the executor", async () => {
    const id = await propose();
    await approve(id);
    await executeApprovedReversal({ reversalId: id, executedBy: "admin-2" });

    const executed = securityEvents.find((e) => e.type === "card_ledger_reversal_executed");
    expect(executed).toBeDefined();
    expect(executed!.details).toContain("2998");
    expect(executed!.details).toContain("admin-1"); // approver
    expect(executed!.details).toContain("admin-2"); // executor
  });
});
