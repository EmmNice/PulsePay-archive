/**
 * Admin financial position tests.
 *
 * These assert the distinctions the previous figures collapsed:
 *
 *   • customer funds are a liability and are never added to platform income
 *   • an internal transfer is not money in, not money out, and is counted once
 *   • failed and refunded rows are not settled volume
 *   • gross fees are not net margin, and a loss-making fee stays visible
 *
 * The volume figures are the ones worth guarding hardest: the old totalVolume
 * summed debits and credits together across every status and counted both legs of
 * every internal transfer, so it moved with activity and looked plausible while
 * meaning nothing.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() { return testDb; },
  pool: {},
}));

const { financialPosition } = await import("../adminFinance");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY, email text, deletion_state varchar NOT NULL DEFAULT 'ACTIVE',
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text DEFAULT 'NGN'
    );
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY, user_id text, wallet_id integer, name text,
      target_amount numeric(10,2) NOT NULL DEFAULT 0,
      saved_amount numeric(10,2) NOT NULL DEFAULT 0,
      interest_rate numeric(5,2) NOT NULL DEFAULT 7.00,
      is_locked boolean NOT NULL DEFAULT false,
      is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false
    );
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY, card_id text, user_id text, currency text DEFAULT 'USD',
      balance numeric(10,2) NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'active'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY, from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2), available_balance_after numeric(12,2),
      type text NOT NULL, direction text,
      status text NOT NULL DEFAULT 'completed', note text,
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
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY, user_id text, wallet_id integer,
      amount numeric(10,2) NOT NULL, fee numeric(10,2) NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'pending', refund_status text,
      refund_requested_by varchar, refund_requested_at timestamp,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY, type text NOT NULL, amount numeric(10,2) NOT NULL,
      wholesale_cost numeric(10,2), net_margin numeric(10,2),
      reference_id text, description text, created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM platform_revenue; DELETE FROM bank_transfers; DELETE FROM transactions;
    DELETE FROM virtual_cards; DELETE FROM vault_savings; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id, email) VALUES ('u1','a@x.com'), ('u2','b@x.com');
    INSERT INTO wallets (id, user_id, balance) VALUES (1,'u1',5000.00), (2,'u2',3000.00);
    SELECT setval('wallets_id_seq', 2);
  `);
});

afterAll(async () => {
  await client.close();
});

describe("customer funds are a liability, kept separate from income", () => {
  it("totals wallets, live vaults and live cards", async () => {
    await client.exec(`
      INSERT INTO vault_savings (user_id, wallet_id, name, saved_amount) VALUES ('u1',1,'Rent',1200.00);
      INSERT INTO virtual_cards (card_id, user_id, balance, status) VALUES ('c1','u1',800.00,'active');
    `);
    const p = await financialPosition();
    expect(p.customerFunds.walletBalances.value).toBe(8000);
    expect(p.customerFunds.vaultSavings.value).toBe(1200);
    expect(p.customerFunds.cardBalances.value).toBe(800);
    expect(p.customerFunds.total.value).toBe(10000);
    // The label has to say what this is, or it gets read as revenue.
    expect(p.customerFunds.total.note).toMatch(/liability/i);
  });

  it("excludes broken and completed vaults, whose money is back in the wallet", async () => {
    // Counting these would report the same naira twice.
    await client.exec(`
      INSERT INTO vault_savings (user_id, wallet_id, name, saved_amount, is_broken)
        VALUES ('u1',1,'Broken',500.00,true);
      INSERT INTO vault_savings (user_id, wallet_id, name, saved_amount, is_completed)
        VALUES ('u1',1,'Done',700.00,true);
      INSERT INTO vault_savings (user_id, wallet_id, name, saved_amount) VALUES ('u2',2,'Live',300.00);
    `);
    const p = await financialPosition();
    expect(p.customerFunds.vaultSavings.value).toBe(300);
  });

  it("excludes terminated cards, which are dead at the issuer", async () => {
    await client.exec(`
      INSERT INTO virtual_cards (card_id, user_id, balance, status) VALUES
        ('c1','u1',400.00,'active'), ('c2','u1',900.00,'terminated'), ('c3','u2',100.00,'frozen');
    `);
    const p = await financialPosition();
    // Frozen still counts — the money is still the customer's.
    expect(p.customerFunds.cardBalances.value).toBe(500);
  });

  it("never presents a total that spans funds and income", async () => {
    await client.exec(`INSERT INTO platform_revenue (type, amount, net_margin) VALUES ('transfer_margin', 50.00, 40.00)`);
    const p = await financialPosition();
    // Customer money and company money are separate branches with no combined
    // figure anywhere in the response.
    expect(p.customerFunds.total.value).toBe(8000);
    expect(p.platformIncome.netMargin.value).toBe(40);
    expect(Object.keys(p)).not.toContain("grandTotal");
  });
});

describe("flow excludes internal transfers and unsettled rows", () => {
  it("counts an internal transfer once, and as neither money in nor out", async () => {
    // The specific defect in the old totalVolume: two rows, both counted, and
    // counted on both sides.
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status)
      VALUES (1, 2, 1000.00, 'transfer_out', 'DEBIT', 'completed'),
             (1, 2, 1000.00, 'transfer_in',  'CREDIT','completed');
    `);
    const p = await financialPosition();
    expect(p.flow.internalTransferVolume.value).toBe(1000);
    expect(p.flow.moneyIn.value).toBe(0);
    expect(p.flow.moneyOut.value).toBe(0);
  });

  it("counts funding as money in and a bill as money out", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status)
      VALUES (NULL, 1, 10000.00, 'funding', 'CREDIT', 'completed'),
             (1, NULL, 450.00,  'airtime', 'DEBIT',  'completed');
    `);
    const p = await financialPosition();
    expect(p.flow.moneyIn.value).toBe(10000);
    expect(p.flow.moneyOut.value).toBe(450);
    expect(p.flow.netFlow.value).toBe(9550);
  });

  it("ignores failed and refunded rows in settled volume", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status)
      VALUES (1, NULL, 900.00, 'airtime', 'DEBIT', 'failed'),
             (1, NULL, 800.00, 'airtime', 'DEBIT', 'refunded'),
             (1, NULL, 100.00, 'airtime', 'DEBIT', 'completed');
    `);
    const p = await financialPosition();
    expect(p.flow.moneyOut.value).toBe(100);
    expect(p.flow.settledTransactionCount).toBe(1);
  });

  it("falls back to wallet sides when direction was never recorded", async () => {
    // Older rows have NULL direction; dropping them would understate flow.
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, status)
      VALUES (NULL, 1, 2000.00, 'funding', 'completed'),
             (1, NULL, 300.00,  'airtime', 'completed');
    `);
    const p = await financialPosition();
    expect(p.flow.moneyIn.value).toBe(2000);
    expect(p.flow.moneyOut.value).toBe(300);
  });
});

describe("income separates gross, provider cost and margin", () => {
  it("reports all three rather than one blended figure", async () => {
    await client.exec(`
      INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin) VALUES
        ('transfer_margin', 50.00, 20.00, 30.00),
        ('fx_spread',      120.00,  0.00, 120.00);
    `);
    const p = await financialPosition();
    expect(p.platformIncome.grossFees.value).toBe(170);
    expect(p.platformIncome.providerCost.value).toBe(20);
    expect(p.platformIncome.netMargin.value).toBe(150);
    expect(p.platformIncome.grossFees.note).toMatch(/not profit/i);
  });

  it("keeps a loss-making operation visible instead of flooring it at zero", async () => {
    // A token transfer still costs us the provider fee. A negative margin is a real
    // loss and must not be hidden inside a positive total.
    await client.exec(`
      INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin) VALUES
        ('transfer_margin', 0.00, 40.00, -40.00),
        ('transfer_margin', 50.00, 10.00, 40.00);
    `);
    const p = await financialPosition();
    expect(p.platformIncome.netMargin.value).toBe(0);
    expect(p.platformIncome.lossMakingRows.value).toBe(1);
  });

  it("treats a row with no recorded cost as pure margin, not zero profit", async () => {
    await client.exec(`INSERT INTO platform_revenue (type, amount) VALUES ('vtu_margin', 75.00)`);
    const p = await financialPosition();
    expect(p.platformIncome.netMargin.value).toBe(75);
  });

  it("breaks income down by revenue type", async () => {
    await client.exec(`
      INSERT INTO platform_revenue (type, amount, net_margin) VALUES
        ('transfer_margin', 50.00, 40.00),
        ('transfer_margin', 50.00, 40.00),
        ('fx_spread',      100.00, 100.00);
    `);
    const p = await financialPosition();
    const transfer = p.platformIncome.byType.find((t) => t.type === "transfer_margin")!;
    expect(transfer.gross).toBe(100);
    expect(transfer.netMargin).toBe(80);
  });

  describe("airtime face value is a pass-through, not a cost of revenue", () => {
    /*
     * The bug this pins, using production's own numbers.
     *
     * `wholesale_cost` means a per-transaction provider FEE for transfers, but the airtime
     * FACE VALUE for top-ups — which the customer has already paid for. Summing the column
     * reported ₦1,164.70 of "provider cost" against ₦181.36 of gross fees: a ₦983 loss on a
     * platform that has never lost money. An operator shown those two numbers side by side
     * would reasonably conclude the pricing was catastrophically wrong.
     */
    beforeEach(async () => {
      await client.exec(`
        INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin) VALUES
          ('airtime_commission',   5.00,  95.00,   5.00),
          ('airtime_commission',  10.00, 190.00,  10.00),
          ('airtime_commission',  26.30, 499.70,  26.30),
          ('airtime_commission',  10.00, 190.00,  10.00),
          ('airtime_commission',  10.00, 190.00,  10.00);
        INSERT INTO platform_revenue (type, amount) VALUES ('airtime_commission', 100.00);
        INSERT INTO platform_revenue (type, amount) VALUES ('transfer_margin', 10.00);
        INSERT INTO platform_revenue (type, amount) VALUES ('transfer_margin', 10.00);
        INSERT INTO platform_revenue (type, amount) VALUES ('fx_spread', 0.02);
        INSERT INTO platform_revenue (type, amount) VALUES ('fx_spread', 0.04);
      `);
    });

    it("REGRESSION: does not report a loss that never happened", async () => {
      const p = await financialPosition();
      expect(p.platformIncome.grossFees.value).toBeCloseTo(181.36, 2);
      // Not 1164.70. Every one of these rows earned its whole fee.
      expect(p.platformIncome.providerCost.value).toBe(0);
      expect(p.platformIncome.netMargin.value).toBeCloseTo(181.36, 2);
    });

    it("holds the invariant grossFees - providerCost = netMargin", async () => {
      /*
       * The property the summed column could not promise, and the reason the cost is now
       * derived from net margin instead. Asserted as an identity so any future revenue type
       * that records cost inconsistently cannot silently break the arithmetic.
       */
      const p = await financialPosition();
      expect(p.platformIncome.grossFees.value - p.platformIncome.providerCost.value).toBeCloseTo(
        p.platformIncome.netMargin.value,
        2,
      );
    });

    it("still reports the cash handed to providers, separately and labelled as pass-through", async () => {
      // "What did we send to providers" is a real question. It is just not "what did our
      // fees cost us", and conflating them was the bug.
      const p = await financialPosition();
      expect(p.platformIncome.providerSettlement.value).toBeCloseTo(1164.7, 2);
      expect(p.platformIncome.providerSettlement.note).toMatch(/pass-through/i);
      expect(p.platformIncome.providerSettlement.note).toMatch(/not.*subtract/i);
    });

    it("keeps a genuine per-transfer provider fee as a real cost", async () => {
      // The fix must not make every cost vanish: a transfer whose provider fee really did
      // eat into the fee we charged still shows up.
      await client.exec(`
        INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin)
        VALUES ('transfer_margin', 50.00, 20.00, 30.00);
      `);
      const p = await financialPosition();
      expect(p.platformIncome.providerCost.value).toBeCloseTo(20, 2);
      expect(p.platformIncome.grossFees.value - p.platformIncome.providerCost.value).toBeCloseTo(
        p.platformIncome.netMargin.value,
        2,
      );
    });

    it("the invariant holds per type as well as in total", async () => {
      const p = await financialPosition();
      for (const row of p.platformIncome.byType) {
        expect(row.gross - row.providerCost, `type ${row.type}`).toBeCloseTo(row.netMargin, 2);
      }
    });
  });
});

describe("integrity surfaces money that needs attention", () => {
  it("reports pending, failed and refunded separately", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type, direction, status) VALUES
        (1, 100.00, 'airtime', 'DEBIT', 'processing'),
        (1, 200.00, 'airtime', 'DEBIT', 'failed'),
        (1, 300.00, 'airtime', 'DEBIT', 'refunded');
    `);
    const p = await financialPosition();
    expect(p.integrity.pending.value).toBe(100);
    expect(p.integrity.failed.value).toBe(200);
    expect(p.integrity.refunded.value).toBe(300);
  });

  it("reports transfers debited but not yet confirmed", async () => {
    await client.exec(`
      INSERT INTO bank_transfers (user_id, wallet_id, amount, status) VALUES ('u1',1,2500.00,'pending');
      INSERT INTO bank_transfers (user_id, wallet_id, amount, status, refund_status)
        VALUES ('u1',1,700.00,'failed','REQUESTED');
    `);
    const p = await financialPosition();
    expect(p.integrity.transfersAwaitingConfirmation.value).toBe(2500);
    expect(p.integrity.transfersFlaggedForRefund.value).toBe(700);
  });

  it("reconciles wallet balances against the last recorded ledger balance", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_after, type, direction, status, created_at)
      VALUES (NULL, 1, 5000.00, 5000.00, 'funding', 'CREDIT', 'completed', '2026-07-01T10:00:00Z'),
             (NULL, 2, 3000.00, 3000.00, 'funding', 'CREDIT', 'completed', '2026-07-01T11:00:00Z');
    `);
    const p = await financialPosition();
    expect(p.integrity.reconciliation.ledgerDerivedFloat.value).toBe(8000);
    expect(p.integrity.reconciliation.difference.value).toBe(0);
    expect(p.integrity.reconciliation.walletSumMatchesLedger).toBe(true);
  });

  it("flags a break when a wallet was moved without a ledger row", async () => {
    // Exactly what this check exists to catch.
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_after, type, direction, status)
      VALUES (NULL, 1, 5000.00, 5000.00, 'funding', 'CREDIT', 'completed');
      UPDATE wallets SET balance = 9999.00 WHERE id = 1;
      DELETE FROM wallets WHERE id = 2;
    `);
    const p = await financialPosition();
    expect(p.integrity.reconciliation.walletSumMatchesLedger).toBe(false);
    expect(p.integrity.reconciliation.difference.value).toBe(4999);
    // The wording must not overclaim: a difference is a signal, not proof of loss.
    expect(p.integrity.reconciliation.explanation).toMatch(/not proof/i);
  });
});

describe("every figure carries its source", () => {
  it("states the query behind each amount", async () => {
    const p = await financialPosition();
    const amounts = [
      p.customerFunds.total, p.customerFunds.walletBalances, p.customerFunds.vaultSavings,
      p.customerFunds.cardBalances, p.platformIncome.grossFees, p.platformIncome.providerCost,
      p.platformIncome.netMargin, p.flow.moneyIn, p.flow.moneyOut,
      p.flow.internalTransferVolume, p.integrity.pending, p.integrity.failed,
    ];
    for (const a of amounts) {
      // A number on a financial dashboard with no provenance cannot be challenged,
      // which is how the figures this replaces stayed wrong.
      expect(a.source.length).toBeGreaterThan(5);
      expect(typeof a.value).toBe("number");
    }
  });

  it("counts customers by lifecycle state", async () => {
    await client.exec(`UPDATE users SET deletion_state = 'RESTRICTED' WHERE id = 'u2'`);
    const p = await financialPosition();
    expect(p.customers.total).toBe(2);
    expect(p.customers.active).toBe(1);
    expect(p.customers.restricted).toBe(1);
  });
});
