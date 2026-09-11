/**
 * A card charge is refunded back onto the CARD (at the issuer), exactly once.
 *
 * These prove the money-safety properties of `refundCardTransactionToCard` against a real
 * Postgres transaction (PGlite), with the issuer adapter mocked:
 *   - it instructs the issuer to fund the card, and records a CREDIT carrying the issuer's
 *     transaction id (so the funding webhook dedupes);
 *   - two racing refunds (or a double-click) credit the card once;
 *   - if the issuer does not confirm, NOTHING is recorded and the charge is left refundable;
 *   - a terminated card cannot be refunded to (there is nowhere to receive it);
 *   - only a real DEBIT/FEE can be refunded.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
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

// The issuer adapter is mocked so we control settlement without a network call.
const fundCardAtIssuer = vi.fn();
vi.mock("../../card_provider_adapter", () => ({
  fundCardAtIssuer: (...args: any[]) => fundCardAtIssuer(...args),
}));

const cardRefund = await import("../cardRefund");

const USER = "u1";
const CARD = "card_swerv_1";
const ADMIN_A = "admin-a";
const ADMIN_B = "admin-b";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      card_id text NOT NULL UNIQUE,
      user_id varchar NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      status text NOT NULL DEFAULT 'active',
      provider text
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
      merchant_name text, merchant_key text, merchant_mcc text, merchant_mid text,
      merchant_city text, merchant_country text,
      provider_category text, is_recurring boolean NOT NULL DEFAULT FALSE, recurring_reason text,
      source_amount_ngn numeric(14,2), fx_rate numeric(14,4), fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6), fx_spread_ngn numeric(14,2),
      reversed_at timestamp, reversed_by text,
      created_at timestamp DEFAULT now()
    );
  `);
});

let debitId: number;

beforeEach(async () => {
  fundCardAtIssuer.mockReset();
  fundCardAtIssuer.mockResolvedValue({
    card: {},
    providerTransactionId: "swerv_txn_1",
    providerReference: "ref_1",
    providerStatus: "COMPLETED",
  });
  await client.exec(`
    DELETE FROM card_transactions; DELETE FROM virtual_cards;
    INSERT INTO virtual_cards (card_id, user_id, balance, status, provider)
      VALUES ('${CARD}', '${USER}', '0.00', 'active', 'swerv');
  `);
  const row: any = await client.query(`
    INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, description)
      VALUES ('${CARD}', '${USER}', '10.0000', 'USD', 'DEBIT', 'SUCCESS', 'Merchant charge')
      RETURNING id
  `);
  debitId = row.rows[0].id;
});

afterAll(async () => {
  await client.close();
});

async function cardBalance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD}'`);
  return parseFloat(r.rows[0].balance);
}
async function creditRows(): Promise<any[]> {
  const r: any = await client.query(
    `SELECT amount, currency, provider_ref, description FROM card_transactions WHERE type = 'CREDIT' AND card_id = '${CARD}'`,
  );
  return r.rows;
}

describe("refund to card via the issuer", () => {
  it("funds the card at the issuer and records a CREDIT carrying the issuer's transaction id", async () => {
    const res = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "duplicate charge" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected success");

    // The issuer was instructed to credit THIS card, in the card's own currency.
    expect(fundCardAtIssuer).toHaveBeenCalledTimes(1);
    expect(fundCardAtIssuer).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: CARD, amount: 10, currency: "USD", issuedBy: "swerv" }),
    );

    // Balance reflected, and the CREDIT carries the issuer's id so the webhook dedupes.
    expect(await cardBalance()).toBe(10);
    const credits = await creditRows();
    expect(credits).toHaveLength(1);
    expect(credits[0].provider_ref).toBe("swerv_txn_1");
    expect(credits[0].currency).toBe("USD");
  });

  it("credits the card exactly once when two admins race the same refund", async () => {
    const [a, b] = await Promise.all([
      cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "dupe" }),
      cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_B, reason: "dupe" }),
    ]);
    const ok = [a, b].filter((r) => r.ok);
    const failed = [a, b].filter((r) => !r.ok);
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as any).failure.code).toBe("ALREADY_REVERSED");
    // The issuer was called once, and the card credited once.
    expect(fundCardAtIssuer).toHaveBeenCalledTimes(1);
    expect(await cardBalance()).toBe(10);
    expect(await creditRows()).toHaveLength(1);
  });

  it("records nothing and leaves the charge refundable when the issuer does not confirm", async () => {
    fundCardAtIssuer.mockRejectedValueOnce(new Error("issuer declined"));
    const res = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("PROVIDER_FAILED");
    // No credit, balance untouched, and the claim released so a retry is possible.
    expect(await cardBalance()).toBe(0);
    expect(await creditRows()).toHaveLength(0);
    const claim: any = await client.query(`SELECT reversed_at FROM card_transactions WHERE id = ${debitId}`);
    expect(claim.rows[0].reversed_at).toBeNull();

    // A retry now succeeds.
    fundCardAtIssuer.mockResolvedValueOnce({ card: {}, providerTransactionId: "swerv_txn_retry", providerReference: null, providerStatus: "COMPLETED" });
    const retry = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "retry" });
    expect(retry.ok).toBe(true);
    expect(await cardBalance()).toBe(10);
  });

  it("refuses to refund to a terminated card (nowhere to receive it)", async () => {
    await client.query(`UPDATE virtual_cards SET status = 'terminated' WHERE card_id = '${CARD}'`);
    const res = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("CARD_NOT_ACTIVE");
    expect(fundCardAtIssuer).not.toHaveBeenCalled();
  });

  it("refuses to refund a CREDIT/REVERSAL row", async () => {
    const credit: any = await client.query(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status)
        VALUES ('${CARD}', '${USER}', '5.0000', 'USD', 'CREDIT', 'SUCCESS') RETURNING id
    `);
    const res = await cardRefund.refundCardTransactionToCard({ txId: credit.rows[0].id, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("NOT_REFUNDABLE");
  });

  it("reports a missing transaction as not found", async () => {
    const res = await cardRefund.refundCardTransactionToCard({ txId: 999999, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("NOT_FOUND");
  });
});
