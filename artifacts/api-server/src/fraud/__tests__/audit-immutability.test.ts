/**
 * Proof that the append-only audit tables are actually append-only.
 *
 * ## Why this test is the point of the whole change
 *
 * `schema.ts` described `compliance_audit_logs` as "immutable — Postgres
 * DENY_AUDIT_MUTATION rule applied at boot" and `compliance.ts` repeated it. The
 * string `DENY_AUDIT_MUTATION` appeared nowhere else in the repository. No rule,
 * no trigger, no revoked grant: the regulatory audit log was an ordinary table
 * that anything with a database connection could rewrite or empty.
 *
 * So a claim of immutability is exactly the kind of thing that must be executed
 * to be believed. This file runs the REAL migration statements — imported from
 * `migrate_fraud.ts`, not copied — against a real Postgres, then tries to tamper
 * with each table and asserts the database refuses.
 *
 * Importing the statements matters. A test with its own private copy of the DDL
 * could pass while production had no trigger whatsoever, which is precisely the
 * failure being corrected here.
 *
 * PGlite is real Postgres compiled to WASM, so the trigger is enforced by an
 * actual plpgsql executor rather than by anything this test controls.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

// db.js would open a real pool at import; only the statement list is needed.
const { FRAUD_MIGRATION_STATEMENTS, APPEND_ONLY_TABLES } = await import("../../migrate_fraud");

const client = new PGlite();

/**
 * Minimal prerequisites for the tables the migration ALTERs.
 *
 * Kept deliberately small: this file's job is to prove the append-only triggers
 * work, not to mirror the whole schema. But the migration is executed verbatim, so
 * every table it touches has to exist — which is itself a useful signal. When the
 * migration grew ALTER TABLE virtual_cards statements, this test failed with
 * `relation "virtual_cards" does not exist` rather than silently skipping them.
 */
const PREREQUISITE_DDL = `
  CREATE TABLE users (
    id text PRIMARY KEY,
    updated_at timestamp,
    postal_code                   varchar
  );
  CREATE TABLE virtual_cards (
    id serial PRIMARY KEY,
    card_id text NOT NULL UNIQUE,
    user_id text NOT NULL,
    status text NOT NULL DEFAULT 'active'
  );
  -- The migration adds SLA and outcome columns to support_tickets and backfills
  -- deadlines from created_at + priority, so those two columns must exist.
  CREATE TABLE support_tickets (
    id serial PRIMARY KEY,
    reference text NOT NULL UNIQUE,
    status text NOT NULL DEFAULT 'SUBMITTED',
    priority text NOT NULL DEFAULT 'normal',
    last_agent_reply_at timestamp,
    created_at timestamp NOT NULL DEFAULT now()
  );
`;

beforeAll(async () => {
  await client.exec(PREREQUISITE_DDL);
  // Run production's migration, statement for statement.
  for (const statement of FRAUD_MIGRATION_STATEMENTS) {
    await client.query(statement);
  }
});

afterAll(async () => {
  await client.close();
});

/** One valid row per protected table, so there is something to try to tamper with. */
async function seed(): Promise<void> {
  await client.exec(`
    DELETE FROM fraud_alert_reviews; DELETE FROM fraud_alerts; DELETE FROM compliance_audit_logs;
    INSERT INTO compliance_audit_logs (actor_id, action_type, provider, payload, severity)
      VALUES ('SYSTEM', 'FRAUD_BLOCK', 'SYSTEM', '{"score":80}', 'CRITICAL');
    INSERT INTO fraud_alerts (user_id, action, amount, rule_codes, score, decision, signals)
      VALUES ('u1', 'transfer.external', 500000.00, '["VELOCITY_COUNT"]', 80, 'BLOCK', '{}');
    INSERT INTO fraud_alert_reviews (alert_id, admin_id, outcome, action_taken)
      VALUES (1, 'admin1', 'CONFIRMED_FRAUD', 'BLOCK_USER');
    INSERT INTO card_lifecycle_events
      (card_id, user_id, action, actor_type, actor_id, previous_status, new_status,
       provider_operation, provider_outcome, sync_status)
      VALUES ('card-1', 'u1', 'FREEZE', 'CUSTOMER', 'u1', 'active', 'frozen',
              'POST /cards/card-1/block', 'SUCCESS', 'CONFIRMED');
    -- The two admin trails. No DELETE first, unlike the rows above: these tables are
    -- protected now, and a DELETE would be refused the moment they hold anything.
    INSERT INTO admin_audit_logs
      (admin_id, admin_email, admin_role, action, category, target_id, target_type, ip_address)
      VALUES ('admin1', 'ops@pulsepay.com.ng', 'SUPER_ADMIN',
              'PATCH /users/:userId/balance', 'USERS', 'u1', 'user', '203.0.113.7');
    INSERT INTO admin_audit_trails (admin_id, admin_email, action, target_type, target_id, ip_address)
      VALUES ('admin1', 'ops@pulsepay.com.ng', 'TRIGGER_PIN_RESET', 'user', 'u1', '203.0.113.7');
  `);
}

describe("the migration actually installs the triggers", () => {
  it("creates a trigger on every table documented as append-only", async () => {
    const r: any = await client.query(`
      SELECT c.relname AS table_name, t.tgname AS trigger_name
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal
    `);
    const byTable = new Map<string, string>(r.rows.map((x: any) => [x.table_name, x.trigger_name]));
    for (const table of APPEND_ONLY_TABLES) {
      expect(byTable.has(table), `${table} has no append-only trigger`).toBe(true);
    }
  });

  it("protects exactly the tables listed, so the list is not decorative", async () => {
    // If APPEND_ONLY_TABLES and the installed triggers can drift, the constant
    // stops meaning anything.
    const r: any = await client.query(`
      SELECT c.relname AS table_name
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgname LIKE '%_append_only'
    `);
    const protectedTables = r.rows.map((x: any) => x.table_name).sort();
    expect(protectedTables).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  it("also installs a TRUNCATE guard on every protected table", async () => {
    // A row-level BEFORE UPDATE OR DELETE trigger does NOT fire for TRUNCATE, so
    // without this a single TRUNCATE would have emptied the "immutable" audit
    // trail with the trigger never running.
    const r: any = await client.query(`
      SELECT c.relname AS table_name
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgname LIKE '%_no_truncate'
    `);
    expect(r.rows.map((x: any) => x.table_name).sort()).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  it("is safe to run twice, because it runs on every boot", async () => {
    for (const statement of FRAUD_MIGRATION_STATEMENTS) {
      await client.query(statement);
    }
    const r: any = await client.query(`
      SELECT count(*)::int AS n FROM pg_trigger t
      WHERE NOT t.tgisinternal AND (t.tgname LIKE '%_append_only' OR t.tgname LIKE '%_no_truncate')
    `);
    // Re-running must not accumulate duplicate triggers, which would fire twice.
    expect(r.rows[0].n).toBe(APPEND_ONLY_TABLES.length * 2);
  });
});

describe("history cannot be rewritten", () => {
  beforeAll(seed);

  /*
   * The list is written out rather than derived from APPEND_ONLY_TABLES on purpose: the
   * assertion above already proves the constant and the installed triggers agree, and
   * this loop proves the behaviour a name in a constant is supposed to buy. Adding the two
   * admin trails here is the point of the exercise — `admin_audit_logs` claimed to be
   * immutable in a schema comment for as long as it existed while a plain DELETE against
   * it succeeded.
   */
  for (const table of [
    "compliance_audit_logs",
    "fraud_alerts",
    "fraud_alert_reviews",
    "card_lifecycle_events",
    "admin_audit_logs",
    "admin_audit_trails",
  ]) {
    it(`refuses an UPDATE on ${table}`, async () => {
      await expect(
        client.query(`UPDATE ${table} SET id = id WHERE id = 1`),
      ).rejects.toThrow(/append-only/i);
    });

    it(`refuses a DELETE on ${table}`, async () => {
      await expect(client.query(`DELETE FROM ${table} WHERE id = 1`)).rejects.toThrow(/append-only/i);
    });

    it(`refuses an unfiltered DELETE on ${table} — the tamper that matters most`, async () => {
      // Wiping the table is the move an attacker covering their tracks makes, and
      // a row-level trigger must stop it too.
      await expect(client.query(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/i);
    });

    it(`refuses TRUNCATE on ${table}`, async () => {
      // The row-level trigger does not fire for TRUNCATE. Without the separate
      // statement-level guard this single command would empty the audit trail.
      await expect(client.query(`TRUNCATE ${table}`)).rejects.toThrow(/append-only/i);
    });

    it(`leaves ${table} intact after a rejected tamper attempt`, async () => {
      const before: any = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
      await client.query(`DELETE FROM ${table}`).catch(() => {});
      await client.query(`UPDATE ${table} SET id = id`).catch(() => {});
      const after: any = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
      expect(after.rows[0].n).toBe(before.rows[0].n);
      expect(after.rows[0].n).toBeGreaterThan(0);
    });
  }

  it("names the table and the operation in the error", async () => {
    // A generic "constraint violation" would leave a developer guessing; the
    // message has to say what was refused.
    await expect(client.query(`DELETE FROM fraud_alerts WHERE id = 1`)).rejects.toThrow(
      /fraud_alerts/,
    );
    await expect(client.query(`DELETE FROM fraud_alerts WHERE id = 1`)).rejects.toThrow(/DELETE/);
  });

  it("still allows INSERT, or the audit trail would be unusable", async () => {
    // The tables must remain writable forward. A trigger that blocked inserts
    // would silently stop all compliance logging.
    await client.query(`
      INSERT INTO compliance_audit_logs (actor_id, action_type, provider, payload, severity)
      VALUES ('admin1', 'FRAUD_ALERT_REVIEWED', 'SYSTEM', '{"ok":true}', 'INFO')
    `);
    await client.query(`
      INSERT INTO fraud_alert_reviews (alert_id, admin_id, outcome, action_taken)
      VALUES (1, 'admin2', 'FALSE_POSITIVE', 'UNBLOCK_USER')
    `);
    const r: any = await client.query(`SELECT count(*)::int AS n FROM fraud_alert_reviews`);
    expect(r.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it("records a change of mind as a new row rather than an edit", async () => {
    // This is why reviews are append-only: the first decision and the reversal
    // must both survive, with their authors.
    const r: any = await client.query(`
      SELECT admin_id, outcome FROM fraud_alert_reviews WHERE alert_id = 1 ORDER BY id
    `);
    expect(r.rows.length).toBeGreaterThanOrEqual(2);
    expect(r.rows[0].outcome).toBe("CONFIRMED_FRAUD");
    expect(r.rows[r.rows.length - 1].outcome).toBe("FALSE_POSITIVE");
    // Different admins, both preserved.
    expect(r.rows[0].admin_id).not.toBe(r.rows[r.rows.length - 1].admin_id);
  });
});

describe("NEGATIVE CONTROL: the trigger is what does the work", () => {
  it("an identical table WITHOUT the trigger is freely rewritable and erasable", async () => {
    // This is what compliance_audit_logs actually was for the whole time it was
    // documented as immutable. Without this control, the tests above could pass
    // for some unrelated reason and stop proving that the trigger is load-bearing.
    await client.exec(`
      CREATE TABLE unprotected_audit (
        id serial PRIMARY KEY, actor_id text NOT NULL, payload text NOT NULL
      );
      INSERT INTO unprotected_audit (actor_id, payload) VALUES ('SYSTEM', '{"score":80}');
    `);

    await client.query(`UPDATE unprotected_audit SET payload = '{"score":0}' WHERE id = 1`);
    const tampered: any = await client.query(`SELECT payload FROM unprotected_audit WHERE id = 1`);
    expect(tampered.rows[0].payload).toBe('{"score":0}');

    await client.query(`DELETE FROM unprotected_audit`);
    const emptied: any = await client.query(`SELECT count(*)::int AS n FROM unprotected_audit`);
    expect(emptied.rows[0].n).toBe(0);
  });
});

describe("the schema the application assumed existed", () => {
  it("creates the compliance tables no migration previously declared", async () => {
    // routes.ts claimed these were "created by runMigrations()". They were not —
    // a fresh environment booted and then failed on the first compliance write.
    for (const table of ["compliance_audit_logs", "compliance_documents"]) {
      const r: any = await client.query(
        `SELECT to_regclass('public.${table}') IS NOT NULL AS present`,
      );
      expect(r.rows[0].present, `${table} missing`).toBe(true);
    }
  });

  it("adds the users columns compliance.ts reads", async () => {
    const r: any = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name IN ('risk_rating','failed_verification_count')
    `);
    expect(r.rows.map((x: any) => x.column_name).sort()).toEqual([
      "failed_verification_count",
      "risk_rating",
    ]);
  });
});
