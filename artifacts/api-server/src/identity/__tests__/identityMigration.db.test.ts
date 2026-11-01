import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const client = new PGlite();
let released = 0;

vi.mock("../../db", () => ({
  db: {},
  pool: {
    connect: async () => ({
      query: (text: string, params?: unknown[]) => client.query(text, params as any[]),
      release: () => {
        released++;
      },
    }),
  },
}));

const { runIdentityVaultMigration } = await import("../../migrate_identity_vault");

// PGlite boots a WASM Postgres on first query (1–4s, more under suite load). That is harness
// start-up, not the migration, so it happens here with its own budget.
beforeAll(async () => {
  await client.query("SELECT 1");
}, 30_000);

afterAll(async () => {
  await client.close();
});

describe("identity vault boot migration", () => {
  it("creates every table under an advisory lock and releases its connection", async () => {
    await runIdentityVaultMigration();
    const { rows } = await client.query<any>(`
      SELECT table_name FROM information_schema.tables
       WHERE table_name IN ('identity_records','identity_verification_events','biometric_consents',
                            'facial_enrollments','facial_verification_sessions','identity_access_logs',
                            'identity_correction_requests')
    `);
    expect(rows).toHaveLength(7);
    expect(released).toBe(1);
  });

  it("is idempotent — a second boot changes nothing and does not fail", async () => {
    await expect(runIdentityVaultMigration()).resolves.toBeUndefined();
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'identity_access_logs_append_only_trg'`);
    expect(rows[0].n).toBe(1);
  });

  it("creates the database-enforced guards the service relies on", async () => {
    const { rows } = await client.query<any>(`SELECT indexname FROM pg_indexes WHERE tablename IN ('facial_enrollments','facial_verification_sessions')`);
    const names = rows.map((r) => r.indexname);
    expect(names).toEqual(
      expect.arrayContaining(["facial_enrollments_one_live_per_user_idx", "facial_sessions_job_idx", "facial_sessions_capture_token_idx"]),
    );
    const checks = await client.query<any>(`SELECT conname FROM pg_constraint WHERE contype = 'c' AND conname LIKE '%product_scope_check'`);
    expect(checks.rows.map((r) => r.conname).sort()).toEqual([
      "biometric_consents_product_scope_check",
      "facial_enrollments_product_scope_check",
      "identity_records_product_scope_check",
      "identity_verification_events_product_scope_check",
    ]);
  });
});
