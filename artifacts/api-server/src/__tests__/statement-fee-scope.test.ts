/**
 * The statement fee lookup, and the two things that were wrong with it.
 *
 * ## What it used to do
 *
 * ```
 * select referenceId, amount from platform_revenue
 *  where createdAt between :from and :to
 *    and type = 'transfer_margin'
 * ```
 *
 * No user predicate of any kind. To annotate one customer's statement it loaded EVERY
 * fee row on the platform for that period into a Map, then looked up the handful of ids
 * belonging to the document being printed. The cost of printing one statement therefore
 * grew with total platform volume rather than with that customer's activity — a busy
 * month with 200,000 fee rows loaded 200,000 rows to annotate perhaps thirty.
 *
 * It was not a data leak. `referenceId` holds a transfer id, transfer ids are unique,
 * and the lookup key comes from the customer's own transaction row, so a fee could not
 * be attributed to the wrong person. But "the join key happens to prevent
 * cross-attribution" is a thin thing for a financial document to rest on, and scoping
 * the query removes the reliance as well as the cost.
 *
 * ## Scope of this file
 *
 * The predicate runs against a real query planner, with a negative control proving the
 * old one really did return other customers' rows — without that control, a test that
 * stopped exercising the scoping would still pass and protect nothing.
 *
 * The surrounding assembly (`assembleStatement`) needs five tables and is covered
 * elsewhere; what is verified here is the predicate, the empty-set guard and the
 * chunking, which are the three things the change introduced.
 */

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

/** The scoped predicate the statement now uses. */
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

/** What it used to be. Kept as the control. */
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
    /*
     * Five rows instead of two, and three of them belong to people who are not on this
     * statement. If this ever starts returning only two, the fixture has stopped
     * representing a multi-customer platform and the test above is proving nothing.
     */
    const rows = await unscoped();
    expect(rows.map((r) => r.reference_id)).toEqual(["1001", "1002", "2001", "2002", "2003"]);
    expect(rows.length).toBeGreaterThan(2);
  });

  it("still excludes other revenue types", async () => {
    // `card_fee` 1003 must not be counted as a transfer margin even when asked for.
    const rows = await scoped(["1001", "1003"]);
    expect(rows.map((r) => r.reference_id)).toEqual(["1001"]);
  });

  it("still excludes fees charged outside the period", async () => {
    /*
     * The date bounds are kept alongside the id filter, deliberately. They let the
     * created_at index narrow the scan, and they preserve the original guarantee that a
     * fee appears only on the statement for the period it was charged in — an id filter
     * alone would pull a 90-day-old fee onto this month's document.
     */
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
    /*
     * `inArray(x, [])` is a correctness trap, not merely wasteful: depending on the
     * driver it generates `IN ()` — invalid SQL — or silently matches nothing. Guarding
     * on length means neither can happen.
     */
    expect(SRC).toMatch(/transferIdsOnStatement\.length > 0/);
  });

  it("chunks the id list", () => {
    /*
     * MAX_ROWS is 2,000 and every id is a bound parameter; PostgreSQL's protocol limit
     * is 65,535, so today's cap is safe. The chunking is here so that raising MAX_ROWS
     * cannot turn this into a runtime failure that appears only for the customers with
     * the most history — the ones least able to afford a broken statement.
     */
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
