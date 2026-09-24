import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() { return testDb; },
  pool: {},
}));

const issuer = {
  shouldFail: false as false | "error" | "timeout",
  settlement: "CONFIRMED" as "CONFIRMED" | "PENDING_CONFIRMATION",
  providerTransactionId: "issuer-txn-1" as string | null,
  ledgerFails: false,
};

let issuerLedger: Array<{
  id: string;
  status: string;
  amount: number;
  type?: string;
  category?: string | null;
  date?: string;
}> = [];

const FX_BASE = 1650;
const FX_MARKUP = 0.015;
function expectedNgn(amountUsd: number): number {
  const gross = Math.round(amountUsd * FX_BASE * 100) / 100;
  const fee = Math.round(gross * FX_MARKUP * 100) / 100;
  return Math.round((gross - fee) * 100) / 100;
}

const providerCalls: string[] = [];

vi.mock("../../card_provider_adapter", () => ({
  async withdrawFromCard(params: { cardId: string; currency: string; amount: number }) {
    providerCalls.push(`withdraw ${params.cardId} ${params.amount}`);
    if (issuer.shouldFail === "timeout") throw new Error("socket hang up");
    if (issuer.shouldFail) throw new Error("the issuer 503 Service Unavailable");
    return {
      settlement: issuer.settlement,
      providerRef: null,
      providerTransactionId: issuer.providerTransactionId,
    };
  },

  async getCardTransactions(cardId: string) {
    providerCalls.push(`ledger ${cardId}`);
    if (issuer.ledgerFails) throw new Error("the issuer 503 Service Unavailable");
    return issuerLedger;
  },
}));

vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: vi.fn(),
  getClientIp: () => "127.0.0.1",
}));

const withdrawal = await import("../withdrawal");
const reconciler = await import("../withdrawalReconciler");

const CARD = "the issuer-card-1";
const USER = "u1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY,
postal_code                   varchar
);
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text,
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    -- Every column the drizzle model selects — drizzle's bare .select() reads
    -- every declared column, and a partial table fails the whole query rather
    -- than degrading. Mirrors cards/__tests__/lifecycle.test.ts.
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      card_id text NOT NULL UNIQUE,
      -- The consecutive-decline streak and its review escalation. Mirrors migrate_swerv.ts;
      -- NOT NULL DEFAULT 0 so the increment cannot evaluate to NULL and stall the streak.
      consecutive_declines integer NOT NULL DEFAULT 0,
      decline_review_required_at timestamp,
      masked_number text,
      expiry_month text,
      expiry_year text,
      card_type text DEFAULT 'VISA',
      currency text DEFAULT 'USD',
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      name_on_card text,
      status text NOT NULL DEFAULT 'active',
      sync_status text,
      sync_attempts integer NOT NULL DEFAULT 0,
      sync_last_error text,
      sync_next_retry_at timestamp,
      pending_operation text,
      freeze_reason text,
      frozen_by text,
      frozen_at timestamp,
      nsf_day integer NOT NULL DEFAULT 0,
      last_maintenance_date timestamp,
      alerts_enabled boolean NOT NULL DEFAULT true,
      full_card_number_encrypted text,
      full_card_number text,
      card_cvv text,
      card_pin_hash text,
      online_payments_enabled boolean NOT NULL DEFAULT true,
      contactless_enabled boolean NOT NULL DEFAULT true,
      spending_limit_usd numeric(10,2),
      card_pin_attempts integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now(),
      archived_at timestamp,
      provider_status text,
      status_synced_at timestamp,
      -- See the note in swervWebhook.test.ts: the event time of the stored balance.
      balance_synced_at timestamp,
      -- virtual_cards.provider: the issuer that holds this card.
      provider text,
      updated_at timestamp DEFAULT now()
    );
    CREATE TABLE card_transactions (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      amount numeric(10,4) NOT NULL,
      currency text NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'SUCCESS',
      description text,
      provider_ref text,
      provider_name text,
      provider_transaction_id text,
      provider_reference text,
      provider_event_type text,
      -- Merchant identity, added with migrate_card_merchants.ts. Present here
      -- because drizzle selects every column in the schema, so a table without
      -- them fails the SELECT rather than just the INSERT.
      merchant_name text,
      merchant_key text,
      merchant_mcc text,
      merchant_mid text,
      merchant_city text,
      merchant_country text,
      -- Recurrence, added with migrate_recurring_charges.ts. Same reason as the
      -- merchant columns above: drizzle selects every column the schema declares, so a
      -- table without these fails reads as well as writes.
      provider_category text,
      is_recurring boolean NOT NULL DEFAULT FALSE,
      recurring_reason text,
      source_amount_ngn numeric(14,2),
      fx_rate numeric(14,4),
      fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6),
      fx_spread_ngn numeric(14,2),
      funding_settled_at timestamp,
      funding_balance_applied_at timestamp,
      -- Added alongside cards/reversal.ts's own test suite (see reversal.test.ts).
      -- Drizzle's bare .insert(cardTransactions) writes every declared column,
      -- so this table has to carry them even though this file never reads them.
      funding_balance_reversed_at timestamp,
      reversed_at timestamp,
      reversed_by text,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE card_settings (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      updated_at timestamp,
      updated_by text
    );
    -- Read by the NGN containment gate. Emptied in beforeEach, so the gate resolves to
    -- its declared default (closed) unless a test opts in explicitly.
    CREATE TABLE bank_controls (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      updated_at timestamp,
      updated_by text
    );
    CREATE TABLE card_withdrawals (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text,
      amount numeric(14,4) NOT NULL,
      currency text NOT NULL,
      provider_settled_amount numeric(14,4),
      status text NOT NULL DEFAULT 'PENDING',
      fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6),
      gross_ngn numeric(14,2),
      fee_ngn numeric(14,2),
      net_ngn numeric(14,2) NOT NULL,
      provider_transaction_id text,
      provider_ref text,
      provider_auth_reference text,
      card_transaction_id integer,
      wallet_transaction_id integer,
      failure_reason text,
      confirmed_at timestamp,
      failed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    -- The partial unique index IS the "one withdrawal in flight per card" rule. It is
    -- created here because the guarantee under test is the database's, not the code's.
    CREATE UNIQUE INDEX card_withdrawals_one_pending_per_card_idx
      ON card_withdrawals (card_id) WHERE status = 'PENDING';
    CREATE UNIQUE INDEX card_withdrawals_provider_ref_idx
      ON card_withdrawals (provider, provider_ref) WHERE provider_ref IS NOT NULL;
    -- One issuer transaction belongs to one withdrawal. Created here because the
    -- guarantee under test is the database's: without it, two rows could claim the same
    -- transaction id and one settlement would match both.
    CREATE UNIQUE INDEX card_withdrawals_provider_txn_idx
      ON card_withdrawals (provider, provider_transaction_id)
      WHERE provider_transaction_id IS NOT NULL;
    /*
     * A reversal no longer claws the naira back directly — it raises a recoverable debt.
     * The UNIQUE on (source, source_ref) is what makes "posted exactly once" a database
     * guarantee, so it belongs in this fixture rather than being assumed.
     */
    CREATE TABLE card_obligations (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      source text NOT NULL,
      source_ref text NOT NULL,
      card_id text,
      provider text,
      provider_ref text,
      reason text NOT NULL,
      amount_usd numeric(14,4),
      amount_ngn numeric(14,2) NOT NULL,
      fx_base_rate numeric(14,4),
      recovered_ngn numeric(14,2) NOT NULL DEFAULT '0.00',
      outstanding_ngn numeric(14,2) NOT NULL,
      status text NOT NULL DEFAULT 'OUTSTANDING',
      written_off_by text,
      settled_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX card_obligations_source_idx
      ON card_obligations (source, source_ref);
    CREATE TABLE card_obligation_recoveries (
      id serial PRIMARY KEY,
      obligation_id integer NOT NULL,
      user_id varchar NOT NULL,
      source text NOT NULL,
      amount_ngn numeric(14,2) NOT NULL,
      amount_usd numeric(14,4),
      fx_rate numeric(14,4),
      transaction_id integer,
      created_at timestamp NOT NULL DEFAULT now()
    );
  `);
});

const REAL_WITHDRAW_CONFIRM_DELAYS = withdrawal.WITHDRAW_CONFIRM_DELAYS_MS;

beforeEach(async () => {
  withdrawal.__setWithdrawConfirmDelays([0, 0, 0]);
  providerCalls.length = 0;
  issuer.shouldFail = false;
  issuer.settlement = "CONFIRMED";
  issuer.providerTransactionId = "issuer-txn-1";
  issuer.ledgerFails = false;
  issuerLedger = [];
  await client.exec(`
    DELETE FROM card_obligation_recoveries; DELETE FROM card_obligations;
    DELETE FROM card_withdrawals;
    DELETE FROM card_transactions; DELETE FROM transactions;
    DELETE FROM virtual_cards; DELETE FROM wallets; DELETE FROM users;
    DELETE FROM card_settings;
    DELETE FROM bank_controls;
    -- The operator's rate, which quoting now requires rather than inventing.
    INSERT INTO card_settings (key, value)
      VALUES ('fx_base_rate', '${FX_BASE}'), ('fx_markup_rate', '${FX_MARKUP}');
    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '0.00');
    INSERT INTO virtual_cards (card_id, user_id, masked_number, currency, balance, status)
      VALUES ('${CARD}', '${USER}', '•••• 4242', 'USD', '10.00', 'active');
  `);
});

afterAll(async () => {
  await client.close();
});

async function walletBalance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM wallets WHERE user_id = '${USER}'`);
  return parseFloat(r.rows[0].balance);
}

async function cardBalance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD}'`);
  return parseFloat(r.rows[0].balance);
}

describe("the race this closes", () => {
  it("credits the wallet at most once when two withdrawals race a card that can only cover one", async () => {
    const [a, b] = await Promise.all([
      withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 }),
      withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 }),
    ]);

    const results = [a, b];
    const succeeded = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);

    expect(succeeded.length).toBe(1);
    expect(failed.length).toBe(1);
    expect((failed[0] as any).failure.code).toBe("INSUFFICIENT_CARD_BALANCE");

    expect(await cardBalance()).toBe(0);
    expect(await walletBalance()).toBe(expectedNgn(10));
  });

  it("never credits the wallet before the card debit is committed", async () => {
    await client.query(`UPDATE virtual_cards SET balance = '0.00' WHERE card_id = '${CARD}'`);
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 5 });

    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("INSUFFICIENT_CARD_BALANCE");
    expect(providerCalls).toEqual([]);
    expect(await walletBalance()).toBe(0);
  });

  it("reverses the card debit when the issuer refuses, leaving the wallet untouched", async () => {
    issuer.shouldFail = "error";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 4 });

    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("ISSUER_REFUSED");
    expect(await cardBalance()).toBe(10);
    expect(await walletBalance()).toBe(0);
  });

  it("a card that does not belong to this customer cannot be withdrawn from", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: "someone-else", cardId: CARD, amount: 1 });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("CARD_NOT_FOUND");
    expect(providerCalls).toEqual([]);
    expect(await cardBalance()).toBe(10);
  });

  it("a terminated card refuses the withdrawal before touching any balance", async () => {
    await client.query(`UPDATE virtual_cards SET status = 'terminated' WHERE card_id = '${CARD}'`);
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("CARD_TERMINATED");
    expect(await cardBalance()).toBe(10);
  });

  it("a successful withdrawal returns the post-debit card and the naira credited", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.amountNgn).toBe(expectedNgn(3));
    expect(parseFloat(result.card.balance)).toBe(7);
    expect(await walletBalance()).toBe(expectedNgn(3));
  });

  it("applies the configured FX conversion fee on the way out", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");

    expect(result.fx).toBeDefined();
    expect(result.fx!.grossNgn).toBe(4950);
    expect(result.fx!.feeNgn).toBe(74.25);
    expect(result.fx!.amountNgn).toBe(4875.75);
    expect(result.fx!.grossNgn - result.fx!.feeNgn).toBeCloseTo(result.fx!.amountNgn, 2);
    expect(result.fx!.baseRate).toBe(FX_BASE);
    expect(result.fx!.effectiveRate).toBeLessThan(FX_BASE);
  });

  it("records the FX snapshot on the withdrawal row", async () => {
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    const rows: any = await client.query(
      `SELECT * FROM card_transactions WHERE card_id = '${CARD}' AND type = 'DEBIT'`,
    );
    expect(rows.rows.length).toBe(1);
    expect(parseFloat(rows.rows[0].fx_base_rate)).toBe(FX_BASE);
    expect(parseFloat(rows.rows[0].fx_spread_ngn)).toBe(74.25);
    expect(parseFloat(rows.rows[0].source_amount_ngn)).toBe(4875.75);
  });

  it("refuses an NGN withdrawal when an operator turns the kill switch off", async () => {
    await client.query(
      `INSERT INTO bank_controls (key, value) VALUES ('ngn_card_money_movement_enabled', 'false')
       ON CONFLICT (key) DO UPDATE SET value = 'false'`,
    );
    await client.query(
      `UPDATE virtual_cards SET currency = 'NGN', balance = '5000.00' WHERE card_id = '${CARD}'`,
    );
    const result = await withdrawal.withdrawFromCard({
      userId: USER,
      cardId: CARD,
      amount: 2000,
      declaredCurrency: "NGN",
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the containment refusal");
    expect(result.failure.code).toBe("NGN_CARD_MOVEMENT_DISABLED");
    expect(await walletBalance()).toBe(0);
    const rows: any = await client.query(`SELECT * FROM card_withdrawals WHERE card_id = '${CARD}'`);
    expect(rows.rows.length).toBe(0);
  });

  it("charges no conversion fee on an NGN card, because no currency is crossed", async () => {
    await client.query(
      `INSERT INTO bank_controls (key, value) VALUES ('ngn_card_money_movement_enabled', 'true')
       ON CONFLICT (key) DO UPDATE SET value = 'true'`,
    );
    await client.query(
      `UPDATE virtual_cards SET currency = 'NGN', balance = '5000.00' WHERE card_id = '${CARD}'`,
    );
    const result = await withdrawal.withdrawFromCard({
      userId: USER,
      cardId: CARD,
      amount: 2000,
      declaredCurrency: "NGN",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.amountNgn).toBe(2000);
    expect(result.fx).toBeUndefined();
    expect(await walletBalance()).toBe(2000);
  });

  it("records exactly one card_transactions row per successful withdrawal, none for a failed one", async () => {
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 2 });
    const okRows: any = await client.query(`SELECT * FROM card_transactions WHERE card_id = '${CARD}'`);
    expect(okRows.rows.length).toBe(1);
    expect(okRows.rows[0].type).toBe("DEBIT");

    issuer.shouldFail = "error";
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 2 });
    expect(await cardBalance()).toBe(8);
  });
});

describe("an issuer that confirms asynchronously", () => {
  beforeEach(() => {
    issuer.settlement = "PENDING_CONFIRMATION";
  });

  async function withdrawals(): Promise<any[]> {
    const r: any = await client.query(`SELECT * FROM card_withdrawals ORDER BY id`);
    return r.rows;
  }

  it("does NOT credit the wallet when the call succeeds", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.pending).toBe(true);
    expect(result.amountNgn).toBe(expectedNgn(3));
    expect(await walletBalance()).toBe(0);
    expect(await cardBalance()).toBe(7);
  });

  it("records the withdrawal as PENDING with the rate locked in", async () => {
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    const [row] = await withdrawals();

    expect(row.status).toBe("PENDING");
    expect(parseFloat(row.amount)).toBe(3);
    expect(parseFloat(row.fx_base_rate)).toBe(FX_BASE);
    expect(parseFloat(row.gross_ngn)).toBe(4950);
    expect(parseFloat(row.fee_ngn)).toBe(74.25);
    expect(parseFloat(row.net_ngn)).toBe(4875.75);
    expect(row.confirmed_at).toBeNull();
  });

  it("leaves the card ledger row PENDING until the issuer confirms", async () => {
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    const r: any = await client.query(`SELECT * FROM card_transactions WHERE card_id = '${CARD}'`);
    expect(r.rows.length).toBe(1);
    expect(r.rows[0].status).toBe("PENDING");
    expect(r.rows[0].type).toBe("DEBIT");
  });

  it("credits the wallet on confirmation, and settles both ledger rows", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    const confirmed = await withdrawal.confirmWithdrawal({
      withdrawalId: result.withdrawalId,
      providerRef: "swerv-ref-1",
    });

    expect(confirmed.ok).toBe(true);
    expect(confirmed.amountNgn).toBe(expectedNgn(3));
    expect(await walletBalance()).toBe(expectedNgn(3));

    const [row] = await withdrawals();
    expect(row.status).toBe("CONFIRMED");
    expect(row.provider_ref).toBe("swerv-ref-1");
    expect(row.confirmed_at).not.toBeNull();
    expect(row.wallet_transaction_id).not.toBeNull();

    const ct: any = await client.query(`SELECT * FROM card_transactions WHERE card_id = '${CARD}'`);
    expect(ct.rows[0].status).toBe("SUCCESS");
    expect(ct.rows[0].provider_ref).toBe("swerv-ref-1");
  });

  it("credits once when the confirmation is delivered twice", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    const first = await withdrawal.confirmWithdrawal({ withdrawalId: result.withdrawalId, providerRef: "r1" });
    const second = await withdrawal.confirmWithdrawal({ withdrawalId: result.withdrawalId, providerRef: "r1" });

    expect(first.alreadyConfirmed).toBeUndefined();
    expect(second.alreadyConfirmed).toBe(true);
    expect(await walletBalance()).toBe(expectedNgn(3));
    const r: any = await client.query(
      `SELECT * FROM transactions WHERE type = 'card_withdrawal'`,
    );
    expect(r.rows.length).toBe(1);
  });

  it("credits once when two confirmations race", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    await Promise.all([
      withdrawal.confirmWithdrawal({ withdrawalId: result.withdrawalId, providerRef: "r1" }),
      withdrawal.confirmWithdrawal({ withdrawalId: result.withdrawalId, providerRef: "r1" }),
    ]);

    expect(await walletBalance()).toBe(expectedNgn(3));
  });

  it("honours the rate quoted at authorisation, not the rate at confirmation", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    await client.query(
      `INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '900')
       ON CONFLICT (key) DO UPDATE SET value = '900'`,
    );

    await withdrawal.confirmWithdrawal({ withdrawalId: result.withdrawalId, providerRef: "r1" });
    expect(await walletBalance()).toBe(expectedNgn(3));
  });

  it("refuses a second withdrawal while one is still in flight", async () => {
    const first = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    expect(first.ok).toBe(true);

    const second = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 2 });
    expect(second.ok).toBe(false);
    expect((second as any).failure.code).toBe("WITHDRAWAL_ALREADY_PENDING");
    expect(await cardBalance()).toBe(7);
    expect((await withdrawals()).length).toBe(1);
  });

  it("refuses the second of two concurrent withdrawals, because the index decides", async () => {
    const [a, b] = await Promise.all([
      withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 }),
      withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 2 }),
    ]);
    const ok = [a, b].filter((r) => r.ok);
    const refused = [a, b].filter((r) => !r.ok);

    expect(ok.length).toBe(1);
    expect(refused.length).toBe(1);
    expect((refused[0] as any).failure.code).toBe("WITHDRAWAL_ALREADY_PENDING");
    const rows = await withdrawals();
    expect(rows.filter((r) => r.status === "PENDING").length).toBe(1);
  });

  it("allows a new withdrawal once the previous one has confirmed", async () => {
    const first = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!first.ok) throw new Error("expected success");
    await withdrawal.confirmWithdrawal({ withdrawalId: first.withdrawalId, providerRef: "r1" });

    const second = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 2 });
    expect(second.ok).toBe(true);
  });

  it("refuses a new withdrawal while an earlier one is parked for review, so holds cannot stack", async () => {
    const first = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    if (!first.ok) throw new Error("expected success");
    expect(await cardBalance()).toBe(9);

    await client.query(`UPDATE card_withdrawals SET status = 'NEEDS_REVIEW' WHERE id = $1`, [
      first.withdrawalId,
    ]);

    const retry = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    expect(retry.ok).toBe(false);
    expect((retry as any).failure.code).toBe("WITHDRAWAL_ALREADY_PENDING");

    expect(await cardBalance()).toBe(9);
    expect((await withdrawals()).length).toBe(1);
  });

  it("tells the customer where the held money actually is, rather than just refusing", async () => {
    const first = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    if (!first.ok) throw new Error("expected success");
    await client.query(`UPDATE card_withdrawals SET status = 'NEEDS_REVIEW' WHERE id = $1`, [
      first.withdrawalId,
    ]);

    const retry = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    const message = (retry as any).failure.message as string;
    expect(message).toMatch(/still held on the card/i);
    expect(message).toMatch(/reach your wallet or be returned/i);
    expect(message).toContain("USD 1");
  });

  it("allows a withdrawal again once the parked one is resolved", async () => {
    const first = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    if (!first.ok) throw new Error("expected success");
    await client.query(`UPDATE card_withdrawals SET status = 'NEEDS_REVIEW' WHERE id = $1`, [
      first.withdrawalId,
    ]);
    expect((await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 })).ok).toBe(false);

    await withdrawal.confirmWithdrawal({ withdrawalId: first.withdrawalId, providerRef: "r1" });

    expect((await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 })).ok).toBe(true);
  });

  it("releases the hold and credits nothing when the issuer refuses the pending withdrawal", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    await withdrawal.failWithdrawal({
      withdrawalId: result.withdrawalId,
      reason: "Insufficient card balance at issuer",
    });

    expect(await cardBalance()).toBe(10);
    expect(await walletBalance()).toBe(0);
    const [row] = await withdrawals();
    expect(row.status).toBe("FAILED");
    expect(row.failure_reason).toContain("Insufficient");

    const ct: any = await client.query(`SELECT * FROM card_transactions WHERE card_id = '${CARD}'`);
    expect(ct.rows[0].status).toBe("FAILED");
  });

  it("releases the hold once when a failure is reported twice", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    await withdrawal.failWithdrawal({ withdrawalId: result.withdrawalId, reason: "refused" });
    await withdrawal.failWithdrawal({ withdrawalId: result.withdrawalId, reason: "refused" });

    expect(await cardBalance()).toBe(10);
  });

  describe("matching a settlement whose amount is net of the provider's fee", () => {
    it("confirms when the provider settled less than left the card", async () => {
      const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 });
      if (!result.ok) throw new Error("expected success");

      const match = await withdrawal.matchPendingWithdrawal({ cardId: CARD, amount: 9.5 });
      expect(match.matched).toBe(true);
      if (!match.matched) throw new Error("expected a match");
      expect(match.providerFeeNgnEquivalent).toBeCloseTo(0.5, 4);
    });

    it("pays the customer the quote for what left THEIR card, not the net figure", async () => {
      const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 });
      if (!result.ok) throw new Error("expected success");

      await withdrawal.confirmWithdrawal({
        withdrawalId: result.withdrawalId,
        providerRef: "txn_1",
        providerSettledAmount: 9.5,
      });

      expect(await walletBalance()).toBe(expectedNgn(10));
    });

    it("records what the provider actually settled, so the spread is reconcilable", async () => {
      const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 });
      if (!result.ok) throw new Error("expected success");
      await withdrawal.confirmWithdrawal({
        withdrawalId: result.withdrawalId,
        providerRef: "txn_1",
        providerSettledAmount: 9.5,
      });

      const r: any = await client.query(`SELECT * FROM card_withdrawals`);
      expect(parseFloat(r.rows[0].amount)).toBe(10);
      expect(parseFloat(r.rows[0].provider_settled_amount)).toBe(9.5);
    });

    it("confirms on an exact match, with no implied provider fee", async () => {
      const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 });
      if (!result.ok) throw new Error("expected success");
      const match = await withdrawal.matchPendingWithdrawal({ cardId: CARD, amount: 10 });
      if (!match.matched) throw new Error("expected a match");
      expect(match.providerFeeNgnEquivalent).toBe(0);
    });

    it("refuses to confirm when MORE came back than went out", async () => {
      const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
      if (!result.ok) throw new Error("expected success");

      const match = await withdrawal.matchPendingWithdrawal({ cardId: CARD, amount: 30 });
      expect(match.matched).toBe(false);
      if (match.matched) throw new Error("expected no match");
      expect(match.reason).toBe("AMOUNT_EXCEEDS_EXPECTED");
      expect(await walletBalance()).toBe(0);
    });

    it("reports NO_PENDING when there is nothing in flight", async () => {
      const match = await withdrawal.matchPendingWithdrawal({ cardId: CARD, amount: 3 });
      expect(match.matched).toBe(false);
      if (match.matched) throw new Error("expected no match");
      expect(match.reason).toBe("NO_PENDING");
    });
  });

  it("will not confirm a withdrawal that has already failed", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");
    await withdrawal.failWithdrawal({ withdrawalId: result.withdrawalId, reason: "refused" });

    const confirmed = await withdrawal.confirmWithdrawal({ withdrawalId: result.withdrawalId });
    expect(confirmed.alreadyConfirmed).toBe(true);
    expect(await walletBalance()).toBe(0);
  });
});

describe("an indeterminate issuer failure", () => {
  it("keeps the hold rather than handing back a balance that may already be gone", async () => {
    issuer.shouldFail = "timeout";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 4 });

    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("ISSUER_INDETERMINATE");
    expect(await cardBalance()).toBe(6);
    expect(await walletBalance()).toBe(0);

    const r: any = await client.query(`SELECT * FROM card_withdrawals`);
    expect(r.rows[0].status).toBe("NEEDS_REVIEW");
  });

  it("tells the customer not to retry", async () => {
    issuer.shouldFail = "timeout";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 4 });
    expect((result as any).failure.message).toMatch(/do not retry/i);
  });

  it("distinguishes a refusal from a timeout, and only the refusal releases the hold", async () => {
    issuer.shouldFail = "error";
    const refused = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 4 });
    expect((refused as any).failure.code).toBe("ISSUER_REFUSED");
    expect(await cardBalance()).toBe(10);
  });

  it("surfaces a parked withdrawal to the operator", async () => {
    issuer.shouldFail = "timeout";
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 4 });
    const review = await withdrawal.withdrawalsNeedingReview();
    expect(review.length).toBe(1);
    expect(review[0].cardId).toBe(CARD);
  });
});

describe("withdrawals the issuer never confirms", () => {
  it("escalates them for review without releasing the hold", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    await client.query(
      `UPDATE card_withdrawals SET created_at = now() - interval '3 hours' WHERE id = ${result.withdrawalId}`,
    );

    const escalated = await withdrawal.sweepStalePendingWithdrawals();
    expect(escalated).toEqual([result.withdrawalId]);

    const r: any = await client.query(`SELECT * FROM card_withdrawals`);
    expect(r.rows[0].status).toBe("NEEDS_REVIEW");
    expect(await cardBalance()).toBe(7);
    expect(await walletBalance()).toBe(0);
  });

  it("leaves a recent pending withdrawal alone", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    expect(await withdrawal.sweepStalePendingWithdrawals()).toEqual([]);
  });
});

describe("a reversal of a confirmed withdrawal", () => {
  async function confirmedWithdrawal(amount: number) {
    issuer.settlement = "PENDING_CONFIRMATION";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount });
    if (!result.ok) throw new Error("expected success");
    await withdrawal.confirmWithdrawal({ withdrawalId: result.withdrawalId, providerRef: "ref-x" });
    return result.withdrawalId;
  }

  it("returns the value to the card and claws the naira back", async () => {
    const id = await confirmedWithdrawal(3);
    expect(await walletBalance()).toBe(expectedNgn(3));

    const result = await withdrawal.reverseConfirmedWithdrawal({
      withdrawalId: id,
      reason: "Reversed by issuer",
    });
    expect(result.ok).toBe(true);
    expect(result.shortfallNgn).toBeUndefined();

    expect(await cardBalance()).toBe(10);
    expect(await walletBalance()).toBe(0);

    const r: any = await client.query(`SELECT * FROM card_withdrawals`);
    expect(r.rows[0].status).toBe("REVERSED");
  });

  it("writes a compensating entry rather than editing the original", async () => {
    const id = await confirmedWithdrawal(3);
    await withdrawal.reverseConfirmedWithdrawal({ withdrawalId: id, reason: "Reversed by issuer" });

    const credit: any = await client.query(`SELECT * FROM transactions WHERE type = 'card_withdrawal'`);
    expect(credit.rows.length).toBe(1);
    expect(parseFloat(credit.rows[0].amount)).toBe(expectedNgn(3));

    const rev: any = await client.query(
      `SELECT * FROM transactions WHERE type = 'card_reversal_recovery'`,
    );
    expect(rev.rows.length).toBe(1);
    expect(parseFloat(rev.rows[0].amount)).toBe(expectedNgn(3));
    expect(String(rev.rows[0].note)).toContain("obligation #");

    const ct: any = await client.query(`SELECT * FROM card_transactions ORDER BY id`);
    expect(ct.rows.map((r: any) => r.type)).toEqual(["DEBIT", "REVERSAL"]);
    expect(ct.rows[0].status).toBe("SUCCESS");
  });

  it("reverses once when the reversal is delivered twice", async () => {
    const id = await confirmedWithdrawal(3);
    await withdrawal.reverseConfirmedWithdrawal({ withdrawalId: id, reason: "r" });
    await withdrawal.reverseConfirmedWithdrawal({ withdrawalId: id, reason: "r" });

    expect(await cardBalance()).toBe(10);
    expect(await walletBalance()).toBe(0);
  });

  it("recovers what it can and keeps the rest outstanding when the proceeds are spent", async () => {
    const id = await confirmedWithdrawal(3);
    await client.query(`UPDATE wallets SET balance = '100.00' WHERE user_id = '${USER}'`);

    const result = await withdrawal.reverseConfirmedWithdrawal({ withdrawalId: id, reason: "r" });
    expect(result.ok).toBe(true);
    expect(result.shortfallNgn).toBe(expectedNgn(3) - 100);

    expect(await cardBalance()).toBe(10);
    expect(await walletBalance()).toBe(0);

    const obligations: any = await client.query(`SELECT * FROM card_obligations`);
    expect(obligations.rows).toHaveLength(1);
    expect(obligations.rows[0].status).toBe("OUTSTANDING");
    expect(parseFloat(obligations.rows[0].amount_ngn)).toBe(expectedNgn(3));
    expect(parseFloat(obligations.rows[0].recovered_ngn)).toBe(100);
    expect(parseFloat(obligations.rows[0].outstanding_ngn)).toBe(expectedNgn(3) - 100);
  });

  it("does not reverse a withdrawal that was never confirmed", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    if (!result.ok) throw new Error("expected success");

    await withdrawal.reverseConfirmedWithdrawal({ withdrawalId: result.withdrawalId, reason: "r" });
    const r: any = await client.query(`SELECT * FROM card_withdrawals`);
    expect(r.rows[0].status).toBe("PENDING");
    expect(await cardBalance()).toBe(7);
  });
});

describe("what the server refuses before touching any balance", () => {
  it.each([0, -5, NaN, Infinity])("refuses an amount of %s", async (amount) => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("INVALID_AMOUNT");
    expect(await cardBalance()).toBe(10);
    expect(providerCalls).toEqual([]);
  });

  it("refuses more than two decimal places rather than rounding them away", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1.005 });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("INVALID_AMOUNT");
    expect(providerCalls).toEqual([]);
  });

  it("accepts exactly two decimal places", async () => {
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1.25 });
    expect(result.ok).toBe(true);
  });

  it("refuses a frozen card", async () => {
    await client.query(`UPDATE virtual_cards SET status = 'frozen' WHERE card_id = '${CARD}'`);
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("CARD_FROZEN");
    expect(await cardBalance()).toBe(10);
    expect(providerCalls).toEqual([]);
  });

  it("refuses a card mid-freeze, because an unconfirmed freeze is not permission", async () => {
    await client.query(`UPDATE virtual_cards SET status = 'freeze_pending' WHERE card_id = '${CARD}'`);
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("CARD_FROZEN");
  });

  it("refuses a withdrawal whose fee would consume the whole proceeds", async () => {
    await client.query(
      `INSERT INTO card_settings (key, value) VALUES ('fx_markup_rate', '1')
       ON CONFLICT (key) DO UPDATE SET value = '1'`,
    );
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("PROCEEDS_TOO_SMALL");
    expect(await cardBalance()).toBe(10);
  });

  it("refuses a currency the caller named wrongly", async () => {
    const result = await withdrawal.withdrawFromCard({
      userId: USER,
      cardId: CARD,
      amount: 50,
      declaredCurrency: "NGN",
    });
    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("CURRENCY_MISMATCH");
    expect(providerCalls).toEqual([]);
  });
});

describe("reconciling a withdrawal the webhook never settled", () => {

  async function pendingWithdrawal(amountUsd = 1) {
    issuer.settlement = "PENDING_CONFIRMATION";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: amountUsd });
    expect(result.ok).toBe(true);
    expect((result as any).pending).toBe(true);
    const [row] = (await client.query(
      `SELECT id, status, provider_transaction_id FROM card_withdrawals ORDER BY id DESC LIMIT 1`,
    )).rows as any[];
    return row as { id: number; status: string; provider_transaction_id: string | null };
  }

  const statusOf = async (id: number) =>
    ((await client.query(`SELECT status FROM card_withdrawals WHERE id = ${id}`)).rows[0] as any).status;

  it("credits the wallet when the issuer's ledger says the money left the card", async () => {
    const row = await pendingWithdrawal(1);
    expect(await walletBalance()).toBe(0);

    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 1 }];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.confirmed).toBe(1);
    expect(await statusOf(row.id)).toBe("CONFIRMED");
    expect(await walletBalance()).toBe(expectedNgn(1));
  });

  it("recovers a withdrawal the sweeper had already parked as NEEDS_REVIEW", async () => {
    const row = await pendingWithdrawal(1);
    await client.query(
      `UPDATE card_withdrawals SET created_at = now() - interval '3 hours' WHERE id = ${row.id}`,
    );
    const escalated = await withdrawal.sweepStalePendingWithdrawals();
    expect(escalated).toContain(row.id);
    expect(await statusOf(row.id)).toBe("NEEDS_REVIEW");

    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 1 }];
    const out = await reconciler.reconcileUnsettledWithdrawals();

    expect(out.confirmed).toBe(1);
    expect(await statusOf(row.id)).toBe("CONFIRMED");
    expect(await walletBalance()).toBe(expectedNgn(1));
  });

  it("puts the money back on the card when the issuer says it was refused", async () => {
    const row = await pendingWithdrawal(1);
    expect(await cardBalance()).toBe(9);

    issuerLedger = [{ id: "issuer-txn-1", status: "DECLINED", amount: 1 }];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.released).toBe(1);
    expect(await statusOf(row.id)).toBe("FAILED");
    expect(await cardBalance()).toBe(10);
    expect(await walletBalance()).toBe(0);
  });

  it("releases a parked withdrawal too, so the hold is not frozen for ever either", async () => {
    const row = await pendingWithdrawal(1);
    await client.query(
      `UPDATE card_withdrawals SET status = 'NEEDS_REVIEW' WHERE id = ${row.id}`,
    );

    issuerLedger = [{ id: "issuer-txn-1", status: "FAILED", amount: 1 }];
    await reconciler.reconcileUnsettledWithdrawals();

    expect(await statusOf(row.id)).toBe("FAILED");
    expect(await cardBalance()).toBe(10);
  });

  it("does nothing at all while the issuer still says PENDING", async () => {
    const row = await pendingWithdrawal(1);
    issuerLedger = [{ id: "issuer-txn-1", status: "PENDING", amount: 1 }];

    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.stillPending).toBe(1);
    expect(out.confirmed).toBe(0);
    expect(out.released).toBe(0);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
    expect(await cardBalance()).toBe(9);
  });

  it("treats an unreachable issuer as no information, not as a failure", async () => {
    const row = await pendingWithdrawal(1);
    issuer.ledgerFails = true;

    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.errors).toBe(1);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await cardBalance()).toBe(9);
    expect(await walletBalance()).toBe(0);
  });

  it("leaves a withdrawal alone when its transaction is not in the ledger", async () => {
    const row = await pendingWithdrawal(1);
    issuerLedger = [{ id: "some-other-txn", status: "SUCCESS", amount: 1 }];

    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.notFound).toBe(1);
    expect(out.confirmed).toBe(0);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
  });

  it("never credits an unclassified debit, even for exactly the right amount", async () => {
    issuer.providerTransactionId = null;
    const row = await pendingWithdrawal(1);
    expect(row.provider_transaction_id).toBeNull();

    issuerLedger = [{ id: "a-purchase-at-a-merchant", status: "SUCCESS", amount: 1 }];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.confirmed).toBe(0);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
  });

  it("never credits a debit the provider calls ordinary card spend", async () => {
    issuer.providerTransactionId = null;
    const row = await pendingWithdrawal(1);

    issuerLedger = [
      { id: "netflix", status: "SUCCESS", amount: 1, category: "Transaction" },
    ];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.confirmed).toBe(0);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
  });

  it("DOES settle without a transaction id when the provider calls it a WITHDRAW", async () => {
    issuer.providerTransactionId = null;
    const row = await pendingWithdrawal(1);
    expect(row.provider_transaction_id).toBeNull();

    issuerLedger = [
      { id: "swerv-ledger-row-9", status: "SUCCESS", amount: 1, category: "WITHDRAW" },
    ];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.confirmed).toBe(1);
    expect(await statusOf(row.id)).toBe("CONFIRMED");
    expect(await walletBalance()).toBe(expectedNgn(1));
  });

  it("refuses when two withdrawal entries could each be the one", async () => {
    issuer.providerTransactionId = null;
    const row = await pendingWithdrawal(1);

    issuerLedger = [
      { id: "w1", status: "SUCCESS", amount: 1, category: "WITHDRAW" },
      { id: "w2", status: "SUCCESS", amount: 1, category: "WITHDRAW" },
    ];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.unmatchable).toBe(1);
    expect(out.confirmed).toBe(0);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
  });

  it("will not settle from a withdrawal that predates this one", async () => {
    issuer.providerTransactionId = null;
    const row = await pendingWithdrawal(1);

    issuerLedger = [
      {
        id: "last-month",
        status: "SUCCESS",
        amount: 1,
        category: "WITHDRAW",
        date: new Date(Date.now() - 30 * 24 * 3600_000).toISOString(),
      },
    ];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.confirmed).toBe(0);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
  });

  it("releases the hold from the category path too, not just the id path", async () => {
    issuer.providerTransactionId = null;
    const row = await pendingWithdrawal(1);
    expect(await cardBalance()).toBe(9);

    issuerLedger = [{ id: "w1", status: "DECLINED", amount: 1, category: "WITHDRAW" }];
    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.released).toBe(1);
    expect(await statusOf(row.id)).toBe("FAILED");
    expect(await cardBalance()).toBe(10);
    expect(await walletBalance()).toBe(0);
  });

  it("carries the provider's category through the DTO at all", async () => {
    const dtos = readFileSync(join(__dirname, "..", "..", "payment", "types", "dtos.ts"), "utf8");
    expect(dtos).toMatch(/category\?: string \| null;/);
    const adapter = readFileSync(
      join(__dirname, "..", "..", "payment", "adapters", "SwervAdapter.ts"),
      "utf8",
    );
    expect(adapter, "the adapter must populate category from the wire").toMatch(
      /category: nonEmpty\(t\.category\) \?\? null/,
    );
  });

  it("refuses to credit when the issuer reports MORE than left the card", async () => {
    const row = await pendingWithdrawal(1);
    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 5 }];

    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.confirmed).toBe(0);
    expect(out.errors).toBe(1);
    expect(await statusOf(row.id)).toBe("PENDING");
    expect(await walletBalance()).toBe(0);
  });

  it("pays the quote for what left the card when the issuer settles net of its own fee", async () => {
    const row = await pendingWithdrawal(1);
    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 0.97 }];

    await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(await statusOf(row.id)).toBe("CONFIRMED");
    expect(await walletBalance()).toBe(expectedNgn(1));
    const [settled] = (await client.query(
      `SELECT provider_settled_amount FROM card_withdrawals WHERE id = ${row.id}`,
    )).rows as any[];
    expect(parseFloat(settled.provider_settled_amount)).toBeCloseTo(0.97, 2);
  });

  it("credits once when the reconciler and the webhook both settle the same withdrawal", async () => {
    const row = await pendingWithdrawal(1);
    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 1 }];

    await Promise.all([
      reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 }),
      withdrawal.confirmWithdrawal({ withdrawalId: row.id, providerRef: "issuer-txn-1" }),
    ]);

    expect(await walletBalance()).toBe(expectedNgn(1));
    const [{ n }] = (await client.query(
      `SELECT COUNT(*)::int AS n FROM transactions WHERE type = 'card_withdrawal'`,
    )).rows as any[];
    expect(n).toBe(1);
  });

  it("leaves a fresh withdrawal to the webhook, and does not call the issuer for it", async () => {
    await pendingWithdrawal(1);
    providerCalls.length = 0;

    const out = await reconciler.reconcileUnsettledWithdrawals();

    expect(out.examined).toBe(0);
    expect(providerCalls.filter((c) => c.startsWith("ledger"))).toEqual([]);
  });

  it("still examines a fresh withdrawal when an operator forces it", async () => {
    await pendingWithdrawal(1);
    issuerLedger = [{ id: "issuer-txn-1", status: "PENDING", amount: 1 }];

    const out = await reconciler.reconcileUnsettledWithdrawals({ olderThanMinutes: 0 });

    expect(out.examined).toBe(1);
  });
});

describe("the reconciliation path is actually reachable", () => {
  const routes = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8");

  it("runs on the same schedule as the stale sweeper", () => {
    expect(routes).toMatch(/cardWithdrawalReconciler\.reconcileUnsettledWithdrawals\(\)/);
    expect(routes).toMatch(/import \* as cardWithdrawalReconciler from "\.\.\/cards\/withdrawalReconciler"/);
  });

  it("reconciles BEFORE escalating, so a late confirmation is settled rather than parked", () => {
    const sweeper = routes.slice(routes.indexOf("function startCardWithdrawalSweeper"));
    const reconcileAt = sweeper.indexOf("reconcileUnsettledWithdrawals");
    const sweepAt = sweeper.indexOf("sweepStalePendingWithdrawals");
    expect(reconcileAt).toBeGreaterThan(-1);
    expect(sweepAt).toBeGreaterThan(-1);
    expect(reconcileAt, "the sweep escalates before the reconciler has asked the issuer").toBeLessThan(
      sweepAt,
    );
  });

  it("does not let a failing reconciler take the sweeper down with it", () => {
    const sweeper = routes.slice(routes.indexOf("function startCardWithdrawalSweeper"));
    const upToSweep = sweeper.slice(0, sweeper.indexOf("sweepStalePendingWithdrawals"));
    expect(upToSweep).toMatch(/try \{[\s\S]*reconcileUnsettledWithdrawals[\s\S]*\} catch/);
  });

  it("exposes the review queue the sweeper's own comment promised", () => {
    expect(routes).toMatch(/"\/api\/admin\/card-withdrawals\/needs-review"/);
    expect(routes).toMatch(/cardWithdrawal\.withdrawalsNeedingReview\(/);
  });

  it("lets an operator force a reconciliation, audited", () => {
    expect(routes).toMatch(/"\/api\/admin\/card-withdrawals\/reconcile"/);
    const at = routes.indexOf('"/api/admin/card-withdrawals/reconcile"');
    const handler = routes.slice(at, at + 1200);
    expect(handler).toMatch(/olderThanMinutes: 0/);
    expect(handler, "an action that can move money must be audited").toMatch(
      /auditLog\(req, "ADMIN_CARD_WITHDRAWAL_RECONCILE"/,
    );
  });

  it("guards both endpoints as card-admin, like every other card admin route", () => {
    for (const path of [
      '"/api/admin/card-withdrawals/needs-review"',
      '"/api/admin/card-withdrawals/reconcile"',
    ]) {
      const at = routes.indexOf(path);
      expect(at, `${path} not registered`).toBeGreaterThan(-1);
      const line = routes.slice(at, routes.indexOf("async (", at));
      for (const guard of ["isAdminMiddleware", "isCardAdminMiddleware"]) {
        expect(line, `${path} is missing ${guard}`).toContain(guard);
      }
    }
  });

  it("shares one settlement-amount rule with the webhook path", () => {
    const pure = readFileSync(join(__dirname, "..", "issuerLedgerMatch.ts"), "utf8");
    expect(pure).toMatch(/export function settlementAmountVerdict/);
    const src = readFileSync(join(__dirname, "..", "withdrawal.ts"), "utf8");
    expect(src).toMatch(/export \{ settlementAmountVerdict \} from "\.\/issuerLedgerMatch"/);
    const recon = readFileSync(join(__dirname, "..", "withdrawalReconciler.ts"), "utf8");
    expect(recon).toMatch(/settlementAmountVerdict\(/);
    for (const [name, text] of [["withdrawal.ts", src], ["withdrawalReconciler.ts", recon]] as const) {
      expect(text, `${name} has its own copy of the tolerance rule`).not.toMatch(/expected \+ tolerance/);
    }
    expect(pure).not.toMatch(/from "\.\.\/db"/);
  });
});

describe("a withdrawal confirms inside the request when the ledger already shows it settled", () => {
  const walletBalance = async (): Promise<number> =>
    Number(
      ((await client.query(`SELECT balance FROM wallets WHERE user_id = '${USER}'`)).rows[0] as any)
        .balance,
    );

  it("keeps the real confirmation window short and bounded", () => {
    const total = REAL_WITHDRAW_CONFIRM_DELAYS.reduce((a, b) => a + b, 0);
    expect(REAL_WITHDRAW_CONFIRM_DELAYS.length).toBeLessThanOrEqual(3);
    expect(total).toBeLessThanOrEqual(5_000);
    expect(REAL_WITHDRAW_CONFIRM_DELAYS[0]).toBeGreaterThan(0);
  });

  it("reports the withdrawal as COMPLETE, not pending, when the ledger confirms it", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 1, category: "WITHDRAW" }];

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(false);
    expect(await walletBalance()).toBe(expectedNgn(1));
  });

  it("still returns pending when the ledger has not caught up", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuerLedger = [];

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(true);
    expect(await walletBalance()).toBe(0);
  });

  it("refuses to confirm a PURCHASE of the same amount", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 1, category: "Transaction" }];

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(true);
    expect(await walletBalance()).toBe(0);
  });

  it("does NOT fail the withdrawal when the ledger says DECLINED", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuerLedger = [{ id: "issuer-txn-1", status: "DECLINED", amount: 1, category: "WITHDRAW" }];

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(true);
    const row = (
      await client.query(
        `SELECT status FROM card_withdrawals WHERE user_id = '${USER}' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0] as any;
    expect(row.status).toBe("PENDING");
  });

  it("refuses to confirm when the ledger reports MORE than left the card", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuerLedger = [{ id: "issuer-txn-1", status: "SUCCESS", amount: 99, category: "WITHDRAW" }];

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(true);
  });

  it("does not read the ledger at all when the issuer returned no identifier", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuer.providerTransactionId = null;
    issuerLedger = [{ id: "whatever", status: "SUCCESS", amount: 1, category: "WITHDRAW" }];

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(true);
    expect(providerCalls.filter((c) => c.startsWith("ledger"))).toHaveLength(0);
  });

  it("refuses to match a ledger entry belonging to a different instruction", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuerLedger = [
      { id: "somebody-elses-txn", status: "SUCCESS", amount: 1, category: "WITHDRAW" },
    ];

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(true);
    expect(await walletBalance()).toBe(0);
  });

  it("survives a ledger read that throws — failing to ask is not a statement about the money", async () => {
    issuer.settlement = "PENDING_CONFIRMATION";
    issuer.ledgerFails = true;

    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending).toBe(true);
  });
});
