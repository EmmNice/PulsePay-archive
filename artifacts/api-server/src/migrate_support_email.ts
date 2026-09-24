import { pool } from "./db";

export async function runSupportEmailMigration(): Promise<{
  columnsAdded: string[];
  attachmentsTableCreated: boolean;
}> {
  const columnsAdded: string[] = [];
  let attachmentsTableCreated = false;

  const client = await pool.connect();
  try {
    const { rows: exists } = await client.query(
      `SELECT to_regclass('public.support_ticket_messages') IS NOT NULL AS present`,
    );
    if (!exists[0]?.present) {
      console.log("[SupportEmailMigration] support_ticket_messages absent — skipping.");
      return { columnsAdded, attachmentsTableCreated };
    }

    await client.query("BEGIN");

    const before = await client.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'support_ticket_messages'
          AND column_name IN ('channel','provider_message_id','email_provider','inbound_provider_event_id')`,
    );
    const had = new Set(before.rows.map((r: any) => r.column_name));

    await client.query(`
      ALTER TABLE support_ticket_messages
        ADD COLUMN IF NOT EXISTS channel                   TEXT NOT NULL DEFAULT 'app',
        ADD COLUMN IF NOT EXISTS provider_message_id       TEXT,
        ADD COLUMN IF NOT EXISTS email_provider            TEXT,
        ADD COLUMN IF NOT EXISTS inbound_provider_event_id TEXT
    `);

    for (const c of ["channel", "provider_message_id", "email_provider", "inbound_provider_event_id"]) {
      if (!had.has(c)) columnsAdded.push(c);
    }

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS support_ticket_messages_inbound_event_idx
        ON support_ticket_messages (inbound_provider_event_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_support_ticket_messages_provider_msg
        ON support_ticket_messages (provider_message_id)
    `);

    const attachBefore = await client.query(
      `SELECT to_regclass('public.support_ticket_attachments') IS NOT NULL AS present`,
    );

    await client.query(`
      CREATE TABLE IF NOT EXISTS support_ticket_attachments (
        id                     SERIAL PRIMARY KEY,
        ticket_id              INTEGER NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
        message_id             INTEGER NOT NULL REFERENCES support_ticket_messages(id) ON DELETE CASCADE,
        filename               TEXT NOT NULL,
        content_type           TEXT,
        size_bytes             INTEGER,
        content_disposition    TEXT,
        provider_attachment_id TEXT,
        provider_email_id      TEXT,
        email_provider         TEXT,
        created_at             TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    attachmentsTableCreated = !attachBefore.rows[0]?.present;

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_support_ticket_attachments_ticket
        ON support_ticket_attachments (ticket_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_support_ticket_attachments_message
        ON support_ticket_attachments (message_id)
    `);

    await client.query("COMMIT");

    if (columnsAdded.length || attachmentsTableCreated) {
      console.log(
        `[SupportEmailMigration] added columns [${columnsAdded.join(", ") || "none"}]` +
          `${attachmentsTableCreated ? ", created support_ticket_attachments" : ""}`,
      );
    }
    return { columnsAdded, attachmentsTableCreated };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
