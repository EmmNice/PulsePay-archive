// The migration DDL, executed.
//
// `migrate_vault_autofund.ts` is idempotent by construction and ends with a post-condition check, but
// none of that is worth anything unless the SQL parses and the constraints do what they claim. This
// runs the configuration-history half of it against a real engine and then tries to violate each
// guarantee.
//
// The backfill is the part most worth proving. Schedules created before history keeping existed have
// no version row, and the migration writes them an opening one dated from the schedule's own
// `created_at` — not from the moment of migration, because claiming that the current settings began
// today would be a false statement about when they took effect, and that statement gets read back to
// a customer.

import { PGlite } from "@electric-sql/pglite";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const client = new PGlite();

/** The configuration-history DDL, mirroring migrate_vault_autofund.ts. */
const DDL = `
  CREATE TABLE IF NOT EXISTS vault_auto_fund_config_versions (
    id               SERIAL PRIMARY KEY,
    schedule_id      INTEGER NOT NULL REFERENCES vault_auto_fund_schedules(id),
    vault_id         INTEGER NOT NULL,
    user_id          VARCHAR NOT NULL,
    wallet_id        INTEGER NOT NULL,
    amount_kobo      INTEGER NOT NULL,
    frequency        TEXT NOT NULL,
    execution_day    INTEGER,
    execution_hour   INTEGER NOT NULL,
    execution_minute INTEGER NOT NULL DEFAULT 0,
    start_date       TIMESTAMP NOT NULL,
    end_date         TIMESTAMP,
    status           TEXT NOT NULL,
    effective_from   TIMESTAMP NOT NULL DEFAULT now(),
    effective_to     TIMESTAMP,
    change_reason    TEXT NOT NULL,
    changed_by       TEXT NOT NULL,
    created_at       TIMESTAMP NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS vault_autofund_cfg_schedule_idx
    ON vault_auto_fund_config_versions (schedule_id, effective_from DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_cfg_one_open
    ON vault_auto_fund_config_versions (schedule_id) WHERE effective_to IS NULL;
  ALTER TABLE vault_auto_fund_config_versions
    ADD CONSTRAINT vault_autofund_cfg_amount_positive CHECK (amount_kobo > 0);
  ALTER TABLE vault_auto_fund_config_versions
    ADD CONSTRAINT vault_autofund_cfg_frequency_known
    CHECK (frequency IN ('daily', 'weekly', 'monthly'));
  ALTER TABLE vault_auto_fund_config_versions
    ADD CONSTRAINT vault_autofund_cfg_status_known
    CHECK (status IN ('active', 'paused', 'cancelled'));
  ALTER TABLE vault_auto_fund_config_versions
    ADD CONSTRAINT vault_autofund_cfg_interval_sane
    CHECK (effective_to IS NULL OR effective_to >= effective_from);
`;

const BACKFILL = `
  INSERT INTO vault_auto_fund_config_versions (
    schedule_id, vault_id, user_id, wallet_id, amount_kobo, frequency,
    execution_day, execution_hour, execution_minute, start_date, end_date,
    status, effective_from, effective_to, change_reason, changed_by
  )
  SELECT
    s.id, s.vault_id, s.user_id, s.wallet_id, s.amount_kobo, s.frequency,
    s.execution_day, s.execution_hour, s.execution_minute, s.start_date, s.end_date,
    s.status, COALESCE(s.created_at, s.start_date), NULL, 'created', 'system:backfill'
  FROM vault_auto_fund_schedules s
  WHERE NOT EXISTS (
    SELECT 1 FROM vault_auto_fund_config_versions v WHERE v.schedule_id = s.id
  )
`;

const OLD_CREATED_AT = "2026-06-01T08:00:00Z";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE vault_auto_fund_schedules (
      id SERIAL PRIMARY KEY, vault_id INTEGER NOT NULL, user_id VARCHAR NOT NULL,
      wallet_id INTEGER NOT NULL, amount_kobo INTEGER NOT NULL, frequency TEXT NOT NULL,
      execution_day INTEGER, execution_hour INTEGER NOT NULL,
      execution_minute INTEGER NOT NULL DEFAULT 0,
      start_date TIMESTAMP NOT NULL, end_date TIMESTAMP,
      status TEXT NOT NULL DEFAULT 'active', next_run_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT now()
    );
  `);
  // A schedule that predates history keeping.
  await client.exec(`
    INSERT INTO vault_auto_fund_schedules
      (vault_id, user_id, wallet_id, amount_kobo, frequency, execution_day, execution_hour,
       start_date, status, next_run_at, created_at)
    VALUES (7, 'user-alice', 1, 500000, 'weekly', 5, 9,
            '${OLD_CREATED_AT}', 'active', '2026-10-02T08:00:00Z', '${OLD_CREATED_AT}');
  `);
  await client.exec(DDL);
}, 60_000);

afterAll(async () => {
  await client.close();
});

async function rows(q: string): Promise<any[]> {
  const r = await client.query(q);
  return r.rows as any[];
}

describe("the DDL applies and is idempotent", () => {
  it("creates the table", async () => {
    const r = await rows(`
      SELECT 1 FROM information_schema.tables
      WHERE table_name = 'vault_auto_fund_config_versions'
    `);
    expect(r).toHaveLength(1);
  });

  it("can be re-run without error, which is what a boot-time migration must survive", async () => {
    // The CHECK constraints are guarded by pg_constraint lookups in the real migration; here the
    // CREATE ... IF NOT EXISTS halves are what must tolerate a second pass.
    await expect(
      client.exec(`
        CREATE TABLE IF NOT EXISTS vault_auto_fund_config_versions (id SERIAL PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS vault_autofund_cfg_schedule_idx
          ON vault_auto_fund_config_versions (schedule_id, effective_from DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_cfg_one_open
          ON vault_auto_fund_config_versions (schedule_id) WHERE effective_to IS NULL;
      `),
    ).resolves.toBeDefined();
  });

  it("has the partial unique index the post-condition check looks for", async () => {
    const r = await rows(`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'vault_autofund_cfg_one_open'
    `);
    expect(r).toHaveLength(1);
    expect(r[0].indexdef).toMatch(/CREATE UNIQUE INDEX/i);
    expect(r[0].indexdef).toMatch(/effective_to IS NULL/i);
  });
});

describe("the backfill dates a version from the schedule, not from the migration", () => {
  it("writes one opening version per pre-existing schedule", async () => {
    await client.exec(BACKFILL);
    const r = await rows(`
      SELECT schedule_id, amount_kobo, change_reason, changed_by, effective_from, effective_to
      FROM vault_auto_fund_config_versions
    `);
    expect(r).toHaveLength(1);
    expect(Number(r[0].amount_kobo)).toBe(500000);
    expect(r[0].change_reason).toBe("created");
    expect(r[0].changed_by).toBe("system:backfill");
    expect(r[0].effective_to).toBeNull();
    // Dated from the schedule's own created_at. Using the migration's clock would assert that the
    // customer's current settings began today, which is false and would be read back to them.
    expect(new Date(r[0].effective_from).toISOString()).toBe(
      new Date(OLD_CREATED_AT).toISOString(),
    );
  });

  it("is safe to run twice and does not duplicate", async () => {
    await client.exec(BACKFILL);
    await client.exec(BACKFILL);
    const r = await rows(`SELECT COUNT(*)::int AS c FROM vault_auto_fund_config_versions`);
    expect(Number(r[0].c)).toBe(1);
  });

  it("marks backfilled rows distinguishably, because they are not observed history", async () => {
    const r = await rows(`
      SELECT changed_by FROM vault_auto_fund_config_versions WHERE changed_by = 'system:backfill'
    `);
    expect(r.length).toBeGreaterThan(0);
  });
});

describe("the constraints refuse what they claim to refuse", () => {
  const base = `
    schedule_id, vault_id, user_id, wallet_id, amount_kobo, frequency,
    execution_hour, start_date, status, change_reason, changed_by
  `;

  it("refuses a second open version for one schedule", async () => {
    // Without this, "what is my Auto Fund now" would have two answers.
    await expect(
      client.exec(`
        INSERT INTO vault_auto_fund_config_versions (${base})
        VALUES (1, 7, 'user-alice', 1, 100000, 'weekly', 9, now(), 'active', 'created', 'customer')
      `),
    ).rejects.toThrow();
  });

  it("refuses a non-positive amount", async () => {
    await expect(
      client.exec(`
        INSERT INTO vault_auto_fund_config_versions (${base}, effective_to)
        VALUES (1, 7, 'user-alice', 1, 0, 'weekly', 9, now(), 'active', 'created', 'customer', now())
      `),
    ).rejects.toThrow();
  });

  it("refuses an unknown frequency", async () => {
    await expect(
      client.exec(`
        INSERT INTO vault_auto_fund_config_versions (${base}, effective_to)
        VALUES (1, 7, 'user-alice', 1, 1000, 'fortnightly', 9, now(), 'active', 'created', 'customer', now())
      `),
    ).rejects.toThrow();
  });

  it("refuses an unknown status", async () => {
    await expect(
      client.exec(`
        INSERT INTO vault_auto_fund_config_versions (${base}, effective_to)
        VALUES (1, 7, 'user-alice', 1, 1000, 'weekly', 9, now(), 'stopped', 'created', 'customer', now())
      `),
    ).rejects.toThrow();
  });

  it("refuses a version that ended before it began", async () => {
    await expect(
      client.exec(`
        INSERT INTO vault_auto_fund_config_versions (${base}, effective_from, effective_to)
        VALUES (1, 7, 'user-alice', 1, 1000, 'weekly', 9, now(), 'active', 'created', 'customer',
                '2026-09-10T00:00:00Z', '2026-09-01T00:00:00Z')
      `),
    ).rejects.toThrow();
  });

  it("refuses a version for a schedule that does not exist", async () => {
    await expect(
      client.exec(`
        INSERT INTO vault_auto_fund_config_versions (${base}, effective_to)
        VALUES (99999, 7, 'user-alice', 1, 1000, 'weekly', 9, now(), 'active', 'created', 'customer', now())
      `),
    ).rejects.toThrow();
  });

  it("accepts a properly closed historical version", async () => {
    await expect(
      client.exec(`
        INSERT INTO vault_auto_fund_config_versions (${base}, effective_from, effective_to)
        VALUES (1, 7, 'user-alice', 1, 250000, 'monthly', 6, now(), 'paused', 'paused', 'customer:fin',
                '2026-07-01T00:00:00Z', '2026-08-01T00:00:00Z')
      `),
    ).resolves.toBeDefined();
  });
});
