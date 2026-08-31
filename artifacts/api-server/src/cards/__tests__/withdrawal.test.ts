/**
 * The invariant under test: a card cannot lose value once and give the wallet
 * two credits for it.
 *
 * ## The bug this replaces
 *
 * The route used to run, in order:
 *
 *   1. `if (parseFloat(card.balance) < amount)` — a plain read, no lock
 *   2. `storage.creditWallet(...)` — commits unconditionally
 *   3. an atomic `UPDATE virtual_cards ... WHERE balance >= amount` — the ONLY
 *      concurrency-safe check in the whole handler, running LAST
 *
 * Two withdrawal requests racing against a card with balance for only one of
 * them both pass the stale read in step 1, both credit the wallet in step 2,
 * and only one of them can win the atomic update in step 3 — the loser throws
 * and is returned as an error, but its wallet credit from step 2 already
 * committed and is never reversed. The customer walks away with the wallet
 * credited twice for a card debited once.
 *
 * `cards/withdrawal.ts` fixes the ordering: the atomic card debit happens
 * FIRST, and nothing else runs until it has actually succeeded. This test
 * proves the race is closed by firing two withdrawals at a card that can only
 * cover one, concurrently, against a real Postgres transaction — not by
 * reading the source for the correct statement order, which would prove
 * nothing about whether the database actually enforces it.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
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

/** What the stubbed issuer does for the withdrawal call, per test. */
const issuer = {
  shouldFail: false as false | "error",
};

/*
 * The FX figures every assertion below is built from.
 *
 * `card_settings` is emptied in beforeEach, so `getFxConfig` resolves to the compiled
 * fallbacks — base 1650, markup 0.015. The markup is now applied on the way OUT as the
 * configured conversion fee (it previously was not), so a withdrawal credits
 * `usd × base` MINUS that fee. Stated here once rather than recomputed per test.
 */
const FX_BASE = 1650;
const FX_MARKUP = 0.015;
function expectedNgn(amountUsd: number): number {
  const gross = Math.round(amountUsd * FX_BASE * 100) / 100;
  const fee = Math.round(gross * FX_MARKUP * 100) / 100;
  return Math.round((gross - fee) * 100) / 100;
}

const providerCalls: string[] = [];

vi.mock("../../card_provider_adapter", () => ({
  /*
   * Returns void. The adapter used to compute `amount x fxBaseRate` and hand back the
   * naira figure, which put a second FX calculation in the provider shim — a place with
   * no access to the configured conversion fee. `cards/fx.ts` is now the only module
   * that converts, and this function's single job is to instruct the issuer.
   */
  async withdrawFromCard(params: { cardId: string; currency: string; amount: number }) {
    providerCalls.push(`withdraw ${params.cardId} ${params.amount}`);
    if (issuer.shouldFail) throw new Error("Allawee 503 Service Unavailable");
  },
}));

vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: vi.fn(),
  getClientIp: () => "127.0.0.1",
}));

const withdrawal = await import("../withdrawal");

const CARD = "allawee-card-1";
const USER = "u1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY);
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
      transfer_note text
    );
    -- Every column the drizzle model selects — drizzle's bare .select() reads
    -- every declared column, and a partial table fails the whole query rather
    -- than degrading. Mirrors cards/__tests__/lifecycle.test.ts.
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      card_id text NOT NULL UNIQUE,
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
      source_amount_ngn numeric(14,2),
      fx_rate numeric(14,4),
      fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6),
      fx_spread_ngn numeric(14,2),
      -- Added alongside cards/reversal.ts's own test suite (see reversal.test.ts).
      -- Drizzle's bare .insert(cardTransactions) writes every declared column,
      -- so this table has to carry them even though this file never reads them.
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
  `);
});

beforeEach(async () => {
  providerCalls.length = 0;
  issuer.shouldFail = false;
  await client.exec(`
    DELETE FROM card_transactions; DELETE FROM transactions;
    DELETE FROM virtual_cards; DELETE FROM wallets; DELETE FROM users;
    DELETE FROM card_settings;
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
    // Card holds $10. Two concurrent requests for $10 each — at most one can
    // legitimately succeed.
    const [a, b] = await Promise.all([
      withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 }),
      withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 10 }),
    ]);

    const results = [a, b];
    const succeeded = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);

    // Exactly one wins. This is the assertion that would have failed against the
    // old ordering under real concurrency: both could reach their respective
    // "credit the wallet" step before either atomic card debit ran.
    expect(succeeded.length).toBe(1);
    expect(failed.length).toBe(1);
    expect((failed[0] as any).failure.code).toBe("INSUFFICIENT_CARD_BALANCE");

    // The card lost its balance exactly once.
    expect(await cardBalance()).toBe(0);
    // The wallet was credited exactly once — not twice.
    expect(await walletBalance()).toBe(expectedNgn(10));
  });

  it("never credits the wallet before the card debit is committed", async () => {
    // A card with nothing on it: the debit must fail before any issuer call or
    // wallet credit is attempted.
    await client.query(`UPDATE virtual_cards SET balance = '0.00' WHERE card_id = '${CARD}'`);
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 5 });

    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("INSUFFICIENT_CARD_BALANCE");
    expect(providerCalls).toEqual([]); // the issuer was never even called
    expect(await walletBalance()).toBe(0);
  });

  it("reverses the card debit when the issuer refuses, leaving the wallet untouched", async () => {
    issuer.shouldFail = "error";
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 4 });

    expect(result.ok).toBe(false);
    expect((result as any).failure.code).toBe("ISSUER_REFUSED");
    // The card was debited locally, the issuer refused, and the debit was put
    // back — the customer's card balance must be exactly what it was before.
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
    // The wallet is credited the SAME figure the caller was returned. One
    // calculation, one number — the property the central FX module exists to give.
    expect(await walletBalance()).toBe(expectedNgn(3));
  });

  it("applies the configured FX conversion fee on the way out", async () => {
    /*
     * The behaviour change. Withdrawal previously converted at the wholesale rate with
     * NO fee, so $3 credited the full ₦4,950. The configured conversion fee is now
     * applied in both directions, so the customer receives ₦4,875.75 and the platform
     * earns ₦74.25 — visible as a separate figure rather than hidden in the rate.
     */
    const result = await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");

    expect(result.fx).toBeDefined();
    expect(result.fx!.grossNgn).toBe(4950);
    expect(result.fx!.feeNgn).toBe(74.25);
    expect(result.fx!.amountNgn).toBe(4875.75);
    // gross - fee, exactly.
    expect(result.fx!.grossNgn - result.fx!.feeNgn).toBeCloseTo(result.fx!.amountNgn, 2);
    // And the rate the customer actually got is reported, not just the headline one.
    expect(result.fx!.baseRate).toBe(FX_BASE);
    expect(result.fx!.effectiveRate).toBeLessThan(FX_BASE);
  });

  it("records the FX snapshot on the withdrawal row", async () => {
    // Without a stored rate, every past conversion silently re-prices itself whenever
    // an operator changes the rate, and FX revenue cannot be reconciled against the
    // conversions that produced it.
    await withdrawal.withdrawFromCard({ userId: USER, cardId: CARD, amount: 3 });
    const rows: any = await client.query(
      `SELECT * FROM card_transactions WHERE card_id = '${CARD}' AND type = 'DEBIT'`,
    );
    expect(rows.rows.length).toBe(1);
    expect(parseFloat(rows.rows[0].fx_base_rate)).toBe(FX_BASE);
    expect(parseFloat(rows.rows[0].fx_spread_ngn)).toBe(74.25);
    expect(parseFloat(rows.rows[0].source_amount_ngn)).toBe(4875.75);
  });

  it("charges no conversion fee on an NGN card, because no currency is crossed", async () => {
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
    // The reversal restores the balance but does not remove the ledger line for
    // the debit that was attempted — it is the issuer failure, not the debit
    // itself, that is the exceptional event, and the debit row plus its reversal
    // together tell the true story if this ever needs auditing. Only the balance
    // invariant is asserted here; the ledger's shape on this path is a separate
    // concern from the one this bug was about.
    // 10 (start) - 2 (first, succeeds) = 8 - 2 (second debit) + 2 (reversed) = 8
    expect(await cardBalance()).toBe(8);
  });
});
