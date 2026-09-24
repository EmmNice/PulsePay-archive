import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { COLUMNS, SETTINGS, addColumnSql, commentColumnSql } = await import("../migrate_card_fx.js");

const client = new PGlite();

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE card_transactions (
      id SERIAL PRIMARY KEY,
      card_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount NUMERIC(10,4) NOT NULL,
      currency TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SUCCESS',
      description TEXT,
      provider_ref TEXT,
      funding_balance_reversed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE card_settings (
      id SERIAL PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      value TEXT NOT NULL,
      description TEXT,
      updated_at TIMESTAMP DEFAULT NOW(),
      updated_by TEXT
    );
  `);
});

afterAll(async () => {
  await client.close();
});

describe("the FX migration SQL actually executes", () => {
  it("adds every column without error", async () => {
    for (const col of COLUMNS) {
      await expect(client.exec(addColumnSql(col)), `ALTER for ${col.name}`).resolves.toBeTruthy();
    }
  });

  it("comments every column without error — the statement that was invalid", async () => {
    for (const col of COLUMNS) {
      await expect(client.exec(commentColumnSql(col)), `COMMENT for ${col.name}`).resolves.toBeTruthy();
    }
  });

  it("never parameterises COMMENT ON, which Postgres rejects", () => {
    for (const col of COLUMNS) {
      const sql = commentColumnSql(col);
      expect(sql).not.toMatch(/\$\d/);
      expect(sql).toMatch(/IS '/);
    }
  });

  it("leaves the columns actually present and readable", async () => {
    const res = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'card_transactions'`,
    );
    const present = res.rows.map((r) => r.column_name);
    for (const col of COLUMNS) {
      expect(present, `${col.name} must exist after the migration`).toContain(col.name);
    }
  });

  it("accepts the exact values the funding route writes", async () => {
    await client.exec(`
      INSERT INTO card_transactions
        (card_id, user_id, amount, currency, type, status, description,
         source_amount_ngn, fx_rate, fx_base_rate, fx_markup_rate, fx_spread_ngn)
      VALUES ('card_1', 'user_1', 2.99, 'USD', 'CREDIT', 'SUCCESS', 'Fund',
              5000.00, 1674.7500, 1650.0000, 0.015000, 66.50)
    `);
    const res = await client.query<Record<string, string>>(
      `SELECT source_amount_ngn, fx_rate, fx_base_rate, fx_markup_rate, fx_spread_ngn FROM card_transactions`,
    );
    expect(parseFloat(res.rows[0].source_amount_ngn)).toBe(5000);
    expect(parseFloat(res.rows[0].fx_rate)).toBeCloseTo(1674.75, 4);
    expect(parseFloat(res.rows[0].fx_markup_rate)).toBeCloseTo(0.015, 6);
    expect(parseFloat(res.rows[0].fx_spread_ngn)).toBeCloseTo(66.5, 2);
  });

  it("is idempotent — a second run changes nothing and throws nothing", async () => {
    for (const col of COLUMNS) {
      await client.exec(addColumnSql(col));
      await client.exec(commentColumnSql(col));
    }
    const res = await client.query<{ n: string }>(`SELECT count(*) AS n FROM card_transactions`);
    expect(parseInt(res.rows[0].n, 10)).toBe(1);
  });

  it("seeds the FX settings, so the rate is operator-controlled from first boot", async () => {
    for (const s of SETTINGS) {
      await client.query(
        `INSERT INTO card_settings (key, value, description) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`,
        [s.key, s.value, s.description],
      );
    }
    const res = await client.query<{ key: string; value: string }>(
      `SELECT key, value FROM card_settings ORDER BY key`,
    );
    const byKey = Object.fromEntries(res.rows.map((r) => [r.key, r.value]));
    expect(byKey.fx_base_rate).toBe("1650");
    expect(byKey.fx_markup_rate).toBe("0.015");
    expect(byKey.fx_is_active).toBe("true");
  });

  it("does not overwrite a rate the operator has already set", async () => {
    await client.query(`UPDATE card_settings SET value = '1800' WHERE key = 'fx_base_rate'`);
    for (const s of SETTINGS) {
      await client.query(
        `INSERT INTO card_settings (key, value, description) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`,
        [s.key, s.value, s.description],
      );
    }
    const res = await client.query<{ value: string }>(
      `SELECT value FROM card_settings WHERE key = 'fx_base_rate'`,
    );
    expect(res.rows[0].value).toBe("1800");
  });

  it("seeds the settings BEFORE the cosmetic comments run", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "migrate_card_fx.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function runCardFxMigrations"));
    const seedIdx = body.indexOf("INSERT INTO card_settings");
    const commentIdx = body.indexOf("commentColumnSql(col)");
    expect(seedIdx).toBeGreaterThan(-1);
    expect(commentIdx).toBeGreaterThan(-1);
    expect(seedIdx, "the settings seed must run before the column comments").toBeLessThan(commentIdx);
    expect(body.slice(commentIdx - 200, commentIdx + 200)).toMatch(/try\s*\{/);
  });
});
