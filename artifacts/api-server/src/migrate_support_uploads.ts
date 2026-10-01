import type { UniquenessQueryable } from "./migrate_account_uniqueness.js";
import { pool } from "./db.js";

/** Files customers attach to their own reports. See `supportTicketUploads` in lib/db. Additive. */
export function supportUploadsCommands(): string[] {
  return [
    `
    CREATE TABLE IF NOT EXISTS support_ticket_uploads (
      id serial PRIMARY KEY,
      ticket_id integer NOT NULL,
      user_id varchar NOT NULL,
      storage_key text NOT NULL,
      filename text NOT NULL,
      content_type text NOT NULL,
      size_bytes integer NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE INDEX IF NOT EXISTS support_ticket_uploads_ticket_idx ON support_ticket_uploads (ticket_id);`,
  ];
}

export async function ensureSupportUploadsTable(q: UniquenessQueryable = pool): Promise<void> {
  for (const sql of supportUploadsCommands()) await q.query(sql);
}
