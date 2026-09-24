import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const client = new PGlite();

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY,
      type text NOT NULL,
      reference_id text,
      amount numeric NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM platform_revenue;`);
  await client.exec(`
    -- Our customer's two transfers.
    INSERT INTO platform_revenue (type, reference_id, amount, created_at)
      VALUES ('transfer_margin', '1001', 26.88, now() - interval '5 days');
    INSERT INTO platform_revenue (type, reference_id, amount, created_at)
      VALUES ('transfer_margin', '1002', 53.75, now() - interval '4 days');
    -- Three other customers, same period. The old query loaded all of these.
    INSERT INTO platform_revenue (type, reference_id, amount, created_at)
      VALUES ('transfer_margin', '2001', 10.00, now() - interval '5 days');
    INSERT INTO platform_revenue (type, reference_id, amount, created_at)
      VALUES ('transfer_margin', '2002', 20.00, now() - interval '4 days');
    INSERT INTO platform_revenue (type, reference_id, amount, created_at)
      VALUES ('transfer_margin', '2003', 30.00, now() - interval '3 days');
    -- A different revenue type, and one outside the period.
    INSERT INTO platform_revenue (type, reference_id, amount, created_at)
      VALUES ('card_fee', '1003', 99.00, now() - interval '4 days');
    INSERT INTO platform_revenue (type, reference_id, amount, created_at)
      VALUES ('transfer_margin', '1004', 77.00, now() - interval '90 days');
  `);
});

afterAll(async () => {
  await client.close();
});

async function scoped(ids: string[]): Promise<Array<{ reference_id: string; amount: string }>> {
  if (ids.length === 0) return [];
  const list = ids.map((_, i) => `$${i + 1}`).join(",");
  const r: any = await client.query(
    `SELECT reference_id, amount FROM platform_revenue
      WHERE created_at >= now() - interval '30 days'
        AND created_at <= now()
        AND type = 'transfer_margin'
        AND reference_id IN (${list})
      ORDER BY reference_id`,
    ids,
  );
  return r.rows;
}

async function unscoped(): Promise<Array<{ reference_id: string }>> {
  const r: any = await client.query(
    `SELECT reference_id FROM platform_revenue
      WHERE created_at >= now() - interval '30 days'
        AND created_at <= now()
        AND type = 'transfer_margin'
      ORDER BY reference_id`,
  );
  return r.rows;
}

describe("the fee lookup only reads this customer's transfers", () => {
  it("returns exactly the customer's own fee rows", async () => {
    const rows = await scoped(["1001", "1002"]);
    expect(rows.map((r) => r.reference_id)).toEqual(["1001", "1002"]);
    expect(rows.map((r) => Number(r.amount))).toEqual([26.88, 53.75]);
  });

  it("NEGATIVE CONTROL: the old query returned other customers' rows too", async () => {
    const rows = await unscoped();
    expect(rows.map((r) => r.reference_id)).toEqual(["1001", "1002", "2001", "2002", "2003"]);
    expect(rows.length).toBeGreaterThan(2);
  });

  it("still excludes other revenue types", async () => {
    const rows = await scoped(["1001", "1003"]);
    expect(rows.map((r) => r.reference_id)).toEqual(["1001"]);
  });

  it("still excludes fees charged outside the period", async () => {
    const rows = await scoped(["1001", "1004"]);
    expect(rows.map((r) => r.reference_id)).toEqual(["1001"]);
  });

  it("finds nothing, without error, when the customer has no transfers", async () => {
    expect(await scoped([])).toEqual([]);
  });
});

describe("the shipped code", () => {
  const SRC = readFileSync(join(import.meta.dirname, "..", "statements.ts"), "utf8");

  it("scopes the query with inArray", () => {
    expect(SRC).toMatch(/inArray\(platformRevenue\.referenceId/);
  });

  it("skips the query entirely for an empty id set", () => {
    expect(SRC).toMatch(/transferIdsOnStatement\.length > 0/);
  });

  it("chunks the id list", () => {
    expect(SRC).toMatch(/CHUNK = \d+/);
    expect(SRC).toMatch(/slice\(i, i \+ CHUNK\)/);
  });

  it("keeps the date bounds as well as the id filter", () => {
    const at = SRC.indexOf("inArray(platformRevenue.referenceId");
    const around = SRC.slice(Math.max(0, at - 700), at + 200);
    expect(around).toContain("gte(platformRevenue.createdAt, from)");
    expect(around).toContain("lte(platformRevenue.createdAt, to)");
  });

  it("derives the ids from rows already fetched, needing no extra round trip", () => {
    expect(SRC).toMatch(/page\s*\n?\s*\.map\(\(r\) => r\.gatewayTransactionReference/);
  });
});
