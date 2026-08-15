import { pool } from "./db";

/**
 * Adds the email channel to the EXISTING support case tables.
 *
 * Nothing here creates a parallel ticket system. It adds four columns to
 * `support_ticket_messages` and one metadata table for inbound attachments, so that
 * a case opened or continued by email is the same row, with the same PP-XXXXXX
 * reference, as one opened in the app.
 *
 * ── WHY THIS NEEDS NO REDO WHEN THE PROVIDER CHANGES ─────────────────────────
 * Every column added is provider-NEUTRAL:
 *
 *   channel                    "app" | "email"  — how it travelled, not who carried it
 *   provider_message_id        RFC-5322 Message-ID / the provider's send id
 *   email_provider             which courier carried THIS message (audit only)
 *   inbound_provider_event_id  the webhook event id, for idempotency
 *
 * Switching EMAIL_PROVIDER therefore requires no migration and no backfill. Old
 * rows keep the name of the provider that actually delivered them, which is what
 * keeps an old thread auditable after a switch — rewriting them to the new
 * provider's name would be a lie about history.
 *
 * Idempotent: ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS throughout, so
 * repeated startups do nothing.
 */
export async function runSupportEmailMigration(): Promise<{
  columnsAdded: string[];
  attachmentsTableCreated: boolean;
}> {
  const columnsAdded: string[] = [];
  let attachmentsTableCreated = false;

  const client = await pool.connect();
  try {
    /*
     * Skip silently when the support tables do not exist yet.
     *
     * runSupportTicketMigration() creates them and runs before this one, but a test
     * database or a partially-initialised environment may not have them. Adding a
     * column to a missing table aborts the transaction, and this migration is not
     * important enough to stop the server booting — email is a channel, not the
     * ledger.
     */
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

    /*
     * The idempotency guarantee for inbound email.
     *
     * Postgres allows unlimited NULLs in a unique index, so every message created
     * in the app is unaffected while a replayed webhook physically cannot insert a
     * second copy — the duplicate raises 23505 instead of appearing twice in the
     * customer's thread. This is the constraint the application code leans on
     * rather than a read-then-write check, which is not atomic across replicas.
     */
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

    /*
     * Metadata only — no bytes, and no local file path.
     *
     * Railway's disk is ephemeral, which the KYC uploads already demonstrate: files
     * written there disappear on the next redeploy. Storing attachment content
     * would manufacture a second silent data-loss bug. The provider id is enough to
     * re-request the file on demand, and providers serve it behind a short-lived
     * signed URL that must not be treated as storage either.
     */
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
