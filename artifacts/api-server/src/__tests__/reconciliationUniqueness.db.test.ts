// One reconciliation report per business day, enforced by the database.
//
// ## What this is defending
//
// `reconciliation_reports` had a primary key and no other constraint. On 2026-09-27 the close ran at its
// anchor and filed a report; the job was then renamed as part of moving it onto the durable scheduler, so
// it had no recorded history, concluded it had never run, and correctly caught up the most recent
// anchor — filing a second identical report for a day already closed. Two rows, same period, each
// claiming to be the close for the 27th.
//
// The catch-up was right. The table should have refused the duplicate. These tests install the real
// migration against a real table and assert it does.
//
// Duplicates are retired, never deleted: this is a compliance record, and a duplicate is evidence of how
// it arose. `superseded_at` removes a row from the uniqueness rule while leaving it readable.

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const client = new PGlite();

const { RECONCILIATION_UNIQUENESS_DDL } = await import("../migrate_reconciliation_uniqueness");

/** The table as it stood before the migration: no reporting_day, no superseded_at, no uniqueness. */
const LEGACY_TABLE = `
  CREATE TABLE reconciliation_reports (
    id                     serial PRIMARY KEY,
    run_date               timestamp NOT NULL DEFAULT now(),
    period_start           timestamp,
    period_end             timestamp,
    total_webhook_events   integer NOT NULL DEFAULT 0,
    total_db_transactions  integer NOT NULL DEFAULT 0,
    matched_count          integer NOT NULL DEFAULT 0,
    discrepancy_count      integer NOT NULL DEFAULT 0,
    total_inflow_webhook   numeric(14,2) DEFAULT 0,
    total_inflow_wallet    numeric(14,2) DEFAULT 0,
    discrepancy_amount_ngn numeric(14,2) DEFAULT 0,
    status                 text NOT NULL DEFAULT 'ok',
    discrepancy_details    text,
    notes                  text
  );
`;

const migrate = async () => {
  for (const sql of RECONCILIATION_UNIQUENESS_DDL) await client.exec(sql);
};

/** A legacy row exactly as production held it: UTC day boundaries, no label. */
const insertLegacy = (id: number, day: string, runDate: string) =>
  client.query(
    `INSERT INTO reconciliation_reports (id, run_date, period_start, period_end, status, notes)
     VALUES ($1, $2, $3, $4, 'ok', $5)`,
    [id, runDate, `${day}T00:00:00.000Z`, `${day}T23:59:59.999Z`, `Nightly run for ${day}`],
  );

const rows = async (sql: string, params: unknown[] = []) => {
  const r: any = await client.query(sql, params as any[]);
  return r.rows;
};

beforeAll(async () => {
  await client.exec("SET TIME ZONE 'UTC'");
});

beforeEach(async () => {
  await client.exec(`DROP TABLE IF EXISTS reconciliation_reports`);
  await client.exec(LEGACY_TABLE);
});

afterAll(async () => {
  await client.close();
});

describe("migrating the real duplicate", () => {
  beforeEach(async () => {
    // Exactly production: id 80 filed at the 27th's anchor, id 81 by the catch-up the next afternoon.
    await insertLegacy(79, "2026-09-26", "2026-09-26T23:59:00.094Z");
    await insertLegacy(80, "2026-09-27", "2026-09-27T23:58:59.997Z");
    await insertLegacy(81, "2026-09-27", "2026-09-28T17:04:07.504Z");
  });

  it("keeps both rows — nothing is deleted", async () => {
    await migrate();
    const all = await rows(`SELECT id FROM reconciliation_reports ORDER BY id`);
    expect(all.map((r: any) => r.id)).toEqual([79, 80, 81]);
  });

  it("retires the later row and keeps the one filed at the day's own anchor", async () => {
    await migrate();
    const [keep, retired] = await rows(
      `SELECT id, superseded_at FROM reconciliation_reports WHERE reporting_day = '2026-09-27' ORDER BY id`,
    );
    expect(keep.id).toBe(80);
    expect(keep.superseded_at, "the close that ran on the day itself is canonical").toBeNull();
    expect(retired.id).toBe(81);
    expect(retired.superseded_at, "the catch-up re-run of a closed day is superseded").not.toBeNull();
  });

  it("labels legacy rows with the UTC day they actually measured, not a relabelled Lagos day", async () => {
    // These rows covered 00:00–23:59 UTC. Calling that a Lagos day would misstate what was measured.
    await migrate();
    const all = await rows(
      `SELECT id, reporting_day::text AS day, period_start FROM reconciliation_reports ORDER BY id`,
    );
    expect(all.map((r: any) => r.day)).toEqual(["2026-09-26", "2026-09-27", "2026-09-27"]);
  });

  it("is safe to run twice, because boot migrations run on every start", async () => {
    await migrate();
    const first = await rows(`SELECT id, superseded_at FROM reconciliation_reports ORDER BY id`);
    await migrate();
    const second = await rows(`SELECT id, superseded_at FROM reconciliation_reports ORDER BY id`);
    expect(second.map((r: any) => r.id)).toEqual(first.map((r: any) => r.id));
    expect(second.filter((r: any) => r.superseded_at === null).length).toBe(2);
  });
});

describe("the rule, once installed", () => {
  beforeEach(migrate);

  const insert = (day: string | null, status = "ok") =>
    client.query(
      `INSERT INTO reconciliation_reports (reporting_day, status, notes) VALUES ($1, $2, $3)`,
      [day, status, day ? `Nightly run for ${day}` : "Error: provider unreachable"],
    );

  it("refuses a second live report for the same business day", async () => {
    await insert("2026-09-28");
    await expect(insert("2026-09-28")).rejects.toThrow(/duplicate key|unique/i);
  });

  it("allows a replacement once the previous one is superseded", async () => {
    await insert("2026-09-28");
    await client.exec(`UPDATE reconciliation_reports SET superseded_at = now() WHERE reporting_day = '2026-09-28'`);

    await expect(insert("2026-09-28")).resolves.toBeDefined();

    const all = await rows(`SELECT count(*)::int AS n FROM reconciliation_reports WHERE reporting_day = '2026-09-28'`);
    expect(all[0].n, "history is kept alongside the current report").toBe(2);
  });

  it("still allows several error rows in one day, which carry no period", async () => {
    // A failure is a fact, not a report on a day. Three failures are three facts.
    await expect(insert(null, "error")).resolves.toBeDefined();
    await expect(insert(null, "error")).resolves.toBeDefined();
    await expect(insert(null, "error")).resolves.toBeDefined();
    const all = await rows(`SELECT count(*)::int AS n FROM reconciliation_reports WHERE reporting_day IS NULL`);
    expect(all[0].n).toBe(3);
  });

  it("allows one report per day across consecutive days", async () => {
    for (const day of ["2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01"]) {
      await expect(insert(day), day).resolves.toBeDefined();
    }
  });

  it("lets a re-run restate the day instead of failing or duplicating", async () => {
    // What the job now does: upsert on the business day. A catch-up refreshes the figures.
    await client.query(
      `INSERT INTO reconciliation_reports (reporting_day, status, total_db_transactions, notes)
       VALUES ('2026-09-28', 'ok', 4, 'first pass')`,
    );
    await client.query(
      `INSERT INTO reconciliation_reports (reporting_day, status, total_db_transactions, notes)
       VALUES ('2026-09-28', 'ok', 9, 'restated')
       ON CONFLICT (reporting_day) WHERE reporting_day IS NOT NULL AND superseded_at IS NULL
       DO UPDATE SET total_db_transactions = EXCLUDED.total_db_transactions, notes = EXCLUDED.notes`,
    );

    const all = await rows(
      `SELECT total_db_transactions, notes FROM reconciliation_reports WHERE reporting_day = '2026-09-28'`,
    );
    expect(all.length, "restated in place, not duplicated").toBe(1);
    expect(all[0].total_db_transactions).toBe(9);
    expect(all[0].notes).toBe("restated");
  });
});
