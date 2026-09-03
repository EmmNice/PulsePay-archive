/**
 * The card-merchant migration.
 *
 * Asserted as SQL strings rather than by running them, which is why
 * `cardMerchantCommands()` is exported separately from its runner. The point is not
 * that Postgres accepts the DDL — it is that the DDL says what the schema says, and
 * that it is safe to run on every boot against a database where it has already run.
 */
import { describe, it, expect } from "vitest";

/*
 * The migration module imports `pool` at load time, which demands a connection
 * string. Stubbed with an address nothing ever dials: these tests assert over the
 * SQL as text and never open a socket. Same approach as
 * `biller-brand-logos.test.ts`, and the reason `cardMerchantCommands()` is exported
 * separately from the runner that uses the pool.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { cardMerchantCommands } = await import("../migrate_card_merchants");

const commands = cardMerchantCommands();
const sql = commands.join("\n");

describe("idempotency", () => {
  it("guards every statement so a re-run is a no-op", () => {
    /*
     * This runs on EVERY boot. A bare CREATE TABLE or ADD COLUMN would throw on the
     * second deploy, and because the runner rethrows, that would take the boot
     * sequence down with it.
     */
    for (const command of commands) {
      const trimmed = command.trim();
      const guarded =
        /CREATE TABLE IF NOT EXISTS/i.test(trimmed) ||
        /ADD COLUMN IF NOT EXISTS/i.test(trimmed) ||
        /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(trimmed);
      expect(guarded, `unguarded statement: ${trimmed.slice(0, 90)}`).toBe(true);
    }
  });

  it("never drops or truncates anything", () => {
    // A migration that runs on boot must not be able to destroy data.
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
    expect(sql).not.toMatch(/\bDELETE FROM\b/i);
  });
});

describe("the merchant columns on card_transactions", () => {
  /*
   * These are what `handleCardTransaction` writes on every card purchase. If any is
   * missing the INSERT fails, its retry fails, and card spend silently stops being
   * recorded — so their presence is not a style check.
   */
  const expected = [
    "merchant_name",
    "merchant_key",
    "merchant_mcc",
    "merchant_mid",
    "merchant_city",
    "merchant_country",
  ];

  for (const column of expected) {
    it(`adds ${column}`, () => {
      expect(sql).toMatch(
        new RegExp(`ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS ${column}\\b`, "i"),
      );
    });
  }

  it("adds them as nullable with no default", () => {
    /*
     * A row written before this existed genuinely has no merchant data. A default
     * would manufacture the appearance of some, and NOT NULL could not be applied
     * to an existing table without one.
     */
    for (const column of expected) {
      const statement = commands.find((c) => c.includes(`ADD COLUMN IF NOT EXISTS ${column}`));
      expect(statement).toBeDefined();
      expect(statement).not.toMatch(/NOT NULL/i);
      expect(statement).not.toMatch(/DEFAULT/i);
    }
  });

  it("stores the descriptor as unbounded text, not a truncating varchar", () => {
    // merchant_name is the evidentiary record a disputed charge turns on.
    const statement = commands.find((c) => c.includes("merchant_name"));
    expect(statement).toMatch(/merchant_name text/i);
    expect(statement).not.toMatch(/varchar\s*\(/i);
  });
});

describe("the card_merchants table", () => {
  it("creates it", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS card_merchants/i);
  });

  it("requires a key and a label", () => {
    /*
     * A row with no key could never be joined to a transaction, so it would be
     * unreachable data. A row with no label exists for nothing — a merchant we
     * cannot name gets no row, and the transaction falls back to its descriptor.
     */
    expect(sql).toMatch(/merchant_key text NOT NULL/i);
    expect(sql).toMatch(/label text NOT NULL/i);
  });

  it("uniquely indexes merchant_key", () => {
    /*
     * Not cosmetic. `recordMerchantSighting` upserts with ON CONFLICT (merchant_key),
     * which REQUIRES a unique index to exist or the INSERT fails outright — meaning
     * every card purchase would error.
     */
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS card_merchants_merchant_key_idx ON card_merchants \(merchant_key\)/i,
    );
  });

  it("carries the resolution audit columns", () => {
    // "Why is there a US Bank logo on my Amazon charge?" has to be answerable from
    // the row rather than by re-running a heuristic.
    expect(sql).toMatch(/resolution_source text/i);
    expect(sql).toMatch(/resolution_score numeric/i);
    expect(sql).toMatch(/review_needed boolean NOT NULL DEFAULT false/i);
  });

  it("defaults seen_count to 1, since a row only exists because it was seen", () => {
    expect(sql).toMatch(/seen_count integer NOT NULL DEFAULT 1/i);
  });

  it("does NOT declare a foreign key from card_transactions.merchant_key", () => {
    /*
     * Deliberate. A transaction is a fact that already happened and must be
     * insertable whether or not a brand row exists; resolution runs afterwards on
     * its own schedule. A FK would let a logo lookup reject a real payment.
     */
    expect(sql).not.toMatch(/REFERENCES card_merchants/i);
  });

  it("seeds nothing", () => {
    /*
     * Unlike biller_brands. The set of merchants a card might be used at is
     * open-ended and unknowable in advance, so a hand-written seed would be a guess
     * about the future — and a wrong guess produces a wrong logo, not an error.
     */
    expect(sql).not.toMatch(/INSERT INTO card_merchants/i);
  });
});

describe("the read path indexes", () => {
  it("indexes (card_id, created_at DESC) on card_transactions", () => {
    /*
     * A pre-existing gap, not one this feature introduced. The transactions endpoint
     * has always done WHERE card_id = $1 ORDER BY created_at DESC LIMIT 100 against a
     * table with no index but its primary key — a sequential scan plus a full sort.
     */
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS card_transactions_card_created_idx ON card_transactions \(card_id, created_at DESC\)/i,
    );
  });

  it("indexes merchant_key partially, skipping the NULL history", () => {
    // Every row written before this migration has a NULL key; indexing those would
    // spend space on entries no query can use.
    expect(sql).toMatch(/card_transactions_merchant_key_idx.*WHERE merchant_key IS NOT NULL/is);
  });
});
