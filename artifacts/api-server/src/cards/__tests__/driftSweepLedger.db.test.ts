/**
 * The drift detector and the reversal machinery must agree about the same ledger.
 *
 * ## The disagreement this closes
 *
 * `computeUnbackedRefund` excludes rows carrying `reversed_at` — a reversed movement is no longer
 * part of the history. `ledgerFigures`, which produces the drift detector's "what our own ledger
 * implies" figure, did not exclude them.
 *
 * So on 2026-09-10 the approved ₦2,998 reversal stamped card ledger rows 28–32, bringing the
 * naira card's real position to ₦1 stored against ₦1 at the issuer — and the detector went on
 * reporting a ₦2,998 discrepancy for a card that no longer had one.
 *
 * A detector that keeps reporting a resolved incident is worse than one that misses it, because
 * operators learn to close its findings without reading them.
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
  async executeRows(query: any) {
    const result: any = await testDb.execute(query);
    return result?.rows ?? result ?? [];
  },
}));

const { ledgerFigures } = await import("../driftSweep.js");

const CARD = "card_underTest";

beforeEach(async () => {
  await client.exec(`
    DROP TABLE IF EXISTS card_transactions;
    CREATE TABLE card_transactions (
      id serial PRIMARY KEY, card_id text NOT NULL, user_id varchar NOT NULL,
      amount numeric(14,4) NOT NULL, currency text NOT NULL, type text NOT NULL,
      status text NOT NULL DEFAULT 'SUCCESS', description text, provider_ref text,
      provider_name text, provider_transaction_id text, provider_reference text, provider_event_type text,
      funding_settled_at timestamp, funding_balance_applied_at timestamp,
      funding_balance_reversed_at timestamp,
      reversed_at timestamp, reversed_by text, created_at timestamp DEFAULT now()
    );
    -- The naira card's shape: a backed ₦1, ₦5,000 of unbacked credits, ₦2,002 of debits, a fee.
    INSERT INTO card_transactions (id, card_id, user_id, amount, currency, type, status, provider_ref) VALUES
      (10, '${CARD}', 'u', '-2500', 'NGN', 'FEE',    'SUCCESS', NULL),
      (11, '${CARD}', 'u', '1',     'NGN', 'CREDIT', 'SUCCESS', 'ref_real'),
      (28, '${CARD}', 'u', '2000',  'NGN', 'CREDIT', 'SUCCESS', NULL),
      (29, '${CARD}', 'u', '2000',  'NGN', 'DEBIT',  'SUCCESS', NULL),
      (30, '${CARD}', 'u', '2',     'NGN', 'DEBIT',  'SUCCESS', NULL),
      (31, '${CARD}', 'u', '2000',  'NGN', 'CREDIT', 'SUCCESS', NULL),
      (32, '${CARD}', 'u', '1000',  'NGN', 'CREDIT', 'SUCCESS', NULL);
  `);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("the derived ledger figure", () => {
  it("is ₦2,999 before any reversal — CREDIT minus DEBIT, fees excluded", async () => {
    const figures = await ledgerFigures(CARD);
    expect(figures.ledgerBalance).toBe(2999);
    expect(figures.feeTotal).toBe(-2500);
  });

  it("drops to ₦1 once the unbacked rows are stamped reversed", async () => {
    /*
     * Exactly what `executeApprovedReversal` does: stamps the rows it counted, deletes nothing.
     * The remaining ₦1 is the credit the issuer really made, which keeps its own row.
     */
    await client.exec(
      `UPDATE card_transactions SET reversed_at = now() WHERE id IN (28,29,30,31,32)`,
    );
    const figures = await ledgerFigures(CARD);
    expect(figures.ledgerBalance).toBe(1);
  });

  it("agrees with the issuer's ₦1 after the reversal, so the finding can close", async () => {
    await client.exec(
      `UPDATE card_transactions SET reversed_at = now() WHERE id IN (28,29,30,31,32)`,
    );
    const providerBalance = 1;
    const storedBalance = 1;
    const { ledgerBalance } = await ledgerFigures(CARD);
    expect(ledgerBalance).toBe(providerBalance);
    expect(ledgerBalance).toBe(storedBalance);
  });

  it("excludes a reversed row from the id list it reports as evidence", async () => {
    await client.exec(`UPDATE card_transactions SET reversed_at = now() WHERE id = 32`);
    const figures = await ledgerFigures(CARD);
    expect(figures.ids).not.toContain(32);
    expect(figures.ids).toContain(31);
  });

  it("still ignores FAILED rows, which never moved anything", async () => {
    await client.exec(
      `INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status)
       VALUES ('${CARD}', 'u', '9999', 'NGN', 'CREDIT', 'FAILED')`,
    );
    expect((await ledgerFigures(CARD)).ledgerBalance).toBe(2999);
  });

  it("removes a duplicated provider credit once it is stamped", async () => {
    /*
     * The other thing 2026-09-10 produced: a replayed funding wrote a second $1.00 row because
     * the dedupe compared the wrong field. Stamping the duplicate must take it out of the derived
     * figure — otherwise the only remedy would be deleting a ledger row, which this codebase does
     * not do to records of money movement.
     */
    await client.exec(
      `INSERT INTO card_transactions (id, card_id, user_id, amount, currency, type, status, provider_ref)
       VALUES (35, '${CARD}', 'u', '1', 'NGN', 'CREDIT', 'SUCCESS', 'ref_real')`,
    );
    expect((await ledgerFigures(CARD)).ledgerBalance).toBe(3000);

    await client.exec(`UPDATE card_transactions SET reversed_at = now() WHERE id = 35`);
    expect((await ledgerFigures(CARD)).ledgerBalance).toBe(2999);
  });
});
