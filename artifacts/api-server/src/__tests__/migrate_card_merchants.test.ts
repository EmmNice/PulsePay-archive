import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { cardMerchantCommands } = await import("../migrate_card_merchants");

const commands = cardMerchantCommands();
const sql = commands.join("\n");

describe("idempotency", () => {
  it("guards every statement so a re-run is a no-op", () => {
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
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
    expect(sql).not.toMatch(/\bDELETE FROM\b/i);
  });
});

describe("the merchant columns on card_transactions", () => {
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
    for (const column of expected) {
      const statement = commands.find((c) => c.includes(`ADD COLUMN IF NOT EXISTS ${column}`));
      expect(statement).toBeDefined();
      expect(statement).not.toMatch(/NOT NULL/i);
      expect(statement).not.toMatch(/DEFAULT/i);
    }
  });

  it("stores the descriptor as unbounded text, not a truncating varchar", () => {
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
    expect(sql).toMatch(/merchant_key text NOT NULL/i);
    expect(sql).toMatch(/label text NOT NULL/i);
  });

  it("uniquely indexes merchant_key", () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS card_merchants_merchant_key_idx ON card_merchants \(merchant_key\)/i,
    );
  });

  it("carries the resolution audit columns", () => {
    expect(sql).toMatch(/resolution_source text/i);
    expect(sql).toMatch(/resolution_score numeric/i);
    expect(sql).toMatch(/review_needed boolean NOT NULL DEFAULT false/i);
  });

  it("defaults seen_count to 1, since a row only exists because it was seen", () => {
    expect(sql).toMatch(/seen_count integer NOT NULL DEFAULT 1/i);
  });

  it("does NOT declare a foreign key from card_transactions.merchant_key", () => {
    expect(sql).not.toMatch(/REFERENCES card_merchants/i);
  });

  it("seeds nothing", () => {
    expect(sql).not.toMatch(/INSERT INTO card_merchants/i);
  });
});

describe("the read path indexes", () => {
  it("indexes (card_id, created_at DESC) on card_transactions", () => {
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS card_transactions_card_created_idx ON card_transactions \(card_id, created_at DESC\)/i,
    );
  });

  it("indexes merchant_key partially, skipping the NULL history", () => {
    expect(sql).toMatch(/card_transactions_merchant_key_idx.*WHERE merchant_key IS NOT NULL/is);
  });
});
