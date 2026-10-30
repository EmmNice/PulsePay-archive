/*
 * The ownership migration drops the old users foreign key on assigned_to_admin_id, whatever it was
 * named, adds the new columns, and can run again on every start.
 */
import { describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

vi.mock("../db.js", () => ({ pool: { query: async () => ({ rows: [] }) } }));
const { supportOwnershipCommands } = await import("../migrate_support_ownership");

describe("support ownership migration", () => {
  it("drops the users foreign key and adds the columns, twice over", async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE users (id varchar PRIMARY KEY);
      CREATE TABLE support_tickets (
        id serial PRIMARY KEY,
        assigned_to_admin_id varchar CONSTRAINT some_old_name REFERENCES users(id)
      );
    `);
    for (let run = 0; run < 2; run++) {
      for (const sql of supportOwnershipCommands()) await db.exec(sql);
    }
    const fks = await db.query(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'support_tickets'::regclass AND contype = 'f'`,
    );
    expect(fks.rows).toHaveLength(0);

    await db.exec(`INSERT INTO support_tickets (assigned_to_admin_id) VALUES ('a-staff-uuid')`);
    const row = await db.query<{ customer_uploads_open: boolean; assigned_to_name: string | null }>(
      `SELECT customer_uploads_open, assigned_to_name FROM support_tickets`,
    );
    expect(row.rows[0]).toEqual({ customer_uploads_open: false, assigned_to_name: null });
  });
});
