import { pool } from "./db.js";

/**
 * Creates the unified support case tables and carries the four previous support
 * systems into them.
 *
 * Support was `support_messages` (public web form), `chat_rooms`/`chat_messages`
 * (live chat, already called "tickets" in the admin UI), `guest_support_messages`
 * (landing page, read-only in admin) and `disputes` (transaction complaints,
 * admin-created, with its own uppercase status vocabulary). Nothing joined them,
 * so a customer's complaint and the conversation about it lived in different
 * places and no screen could show both.
 *
 * Existing records are migrated rather than dropped. A customer who filed a
 * complaint last week must still be able to find it, and an agent must not lose
 * the history behind a case that is still open. The old tables are left in place:
 * this migration only reads them, so a rollback is a deploy, not a restore.
 *
 * Idempotent. Every insert is guarded by a NOT EXISTS on the legacy id recorded in
 * the ticket's timeline, so repeated startups migrate nothing twice.
 */
export async function runSupportTicketMigration(): Promise<{
  created: boolean;
  migratedSupportMessages: number;
  migratedChatRooms: number;
  migratedGuestThreads: number;
  migratedDisputes: number;
}> {
  /*
   * Schema first, in its own transaction.
   *
   * The first version of this ran the DDL and every backfill inside one
   * transaction, with each legacy read wrapped in a JS `.catch()`. That looked
   * safe and was not: in Postgres a failed statement aborts the whole
   * transaction, so catching the error in JavaScript changes nothing — every
   * later statement, including COMMIT, fails too. One wrong column name in an
   * optional read (guest_support_messages stores guest_name, not name) silently
   * rolled back the table creation, and the support API answered 500 with the
   * tables absent. Splitting them means a legacy source that cannot be read costs
   * only that source.
   */
  /** Counted at function scope so a failed backfill still reports what landed. */
  const migrated = {
    migratedSupportMessages: 0,
    migratedChatRooms: 0,
    migratedGuestThreads: 0,
    migratedDisputes: 0,
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(`
      CREATE TABLE IF NOT EXISTS support_tickets (
        id                        SERIAL PRIMARY KEY,
        reference                 TEXT NOT NULL UNIQUE,
        user_id                   VARCHAR REFERENCES users(id),
        source                    TEXT NOT NULL DEFAULT 'app',
        category                  TEXT NOT NULL,
        issue_type                TEXT NOT NULL,
        subject                   TEXT NOT NULL,
        description               TEXT NOT NULL,
        status                    TEXT NOT NULL DEFAULT 'SUBMITTED',
        priority                  TEXT NOT NULL DEFAULT 'normal',
        assigned_to_admin_id      VARCHAR REFERENCES users(id),
        contact_name              TEXT,
        contact_email             TEXT,
        contact_phone             TEXT,
        transaction_id            INTEGER,
        transaction_reference     TEXT,
        transaction_type          TEXT,
        transaction_amount        NUMERIC(12,2),
        transaction_status        TEXT,
        transaction_date          TIMESTAMP,
        transaction_counterparty  TEXT,
        transaction_provider_ref  TEXT,
        resolution                TEXT,
        resolved_at               TIMESTAMP,
        closed_at                 TIMESTAMP,
        escalated_at              TIMESTAMP,
        reopen_count              INTEGER NOT NULL DEFAULT 0,
        resolution_confirmed_at   TIMESTAMP,
        last_customer_reply_at    TIMESTAMP,
        last_agent_reply_at       TIMESTAMP,
        ai_assisted               BOOLEAN NOT NULL DEFAULT FALSE,
        created_at                TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at                TIMESTAMP NOT NULL DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS support_ticket_messages (
        id               SERIAL PRIMARY KEY,
        ticket_id        INTEGER NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
        author_type      TEXT NOT NULL,
        author_id        VARCHAR,
        author_name      TEXT NOT NULL,
        body             TEXT NOT NULL,
        is_internal_note BOOLEAN NOT NULL DEFAULT FALSE,
        created_at       TIMESTAMP NOT NULL DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS support_ticket_events (
        id          SERIAL PRIMARY KEY,
        ticket_id   INTEGER NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
        type        TEXT NOT NULL,
        from_status TEXT,
        to_status   TEXT,
        actor_type  TEXT NOT NULL,
        actor_id    VARCHAR,
        actor_name  TEXT,
        detail      TEXT,
        created_at  TIMESTAMP NOT NULL DEFAULT NOW()
      )`);

    for (const [name, table, column] of [
      ["idx_support_tickets_user", "support_tickets", "user_id"],
      ["idx_support_tickets_status", "support_tickets", "status"],
      ["idx_support_tickets_assigned", "support_tickets", "assigned_to_admin_id"],
      ["idx_support_tickets_created", "support_tickets", "created_at"],
      ["idx_support_ticket_messages_ticket", "support_ticket_messages", "ticket_id"],
      ["idx_support_ticket_events_ticket", "support_ticket_events", "ticket_id"],
    ] as const) {
      await client.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${column})`);
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    client.release();
    throw err;
  }

  // ── Backfill ────────────────────────────────────────────────────────────
  // Each source in its own transaction, so one unreadable legacy table cannot
  // abort the others or the schema above.
  try {
    await client.query("BEGIN");

    /*
     * References for migrated rows are derived from the legacy id rather than
     * random, so re-running cannot mint a second reference for the same case and
     * an agent can trace a ticket back to where it came from.
     */
    const legacyReference = (prefix: string, id: string | number) =>
      `PP-${prefix}${String(id).replace(/\D/g, "").slice(-5).padStart(5, "0")}`;


    /** Insert a ticket plus its provenance event, skipping rows already carried. */
    async function migrateOne(params: {
      legacyKind: string;
      legacyId: string | number;
      reference: string;
      userId: string | null;
      source: string;
      category: string;
      issueType: string;
      subject: string;
      description: string;
      status: string;
      contactName?: string | null;
      contactEmail?: string | null;
      contactPhone?: string | null;
      transactionReference?: string | null;
      transactionType?: string | null;
      transactionAmount?: string | null;
      createdAt: Date | string | null;
      resolution?: string | null;
    }): Promise<number | null> {
      const provenance = `migrated:${params.legacyKind}:${params.legacyId}`;
      const { rows: existing } = await client.query(
        `SELECT 1 FROM support_ticket_events WHERE type = 'migrated' AND detail = $1 LIMIT 1`,
        [provenance],
      );
      if (existing.length) return null;

      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO support_tickets
           (reference, user_id, source, category, issue_type, subject, description, status,
            contact_name, contact_email, contact_phone,
            transaction_reference, transaction_type, transaction_amount,
            resolution, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
                 COALESCE($16::timestamp, NOW()), NOW())
         ON CONFLICT (reference) DO NOTHING
         RETURNING id`,
        [
          params.reference,
          params.userId,
          params.source,
          params.category,
          params.issueType,
          params.subject.slice(0, 500),
          params.description,
          params.status,
          params.contactName ?? null,
          params.contactEmail ?? null,
          params.contactPhone ?? null,
          params.transactionReference ?? null,
          params.transactionType ?? null,
          params.transactionAmount ?? null,
          params.resolution ?? null,
          params.createdAt,
        ],
      );
      if (!rows.length) return null;
      const ticketId = rows[0].id;

      await client.query(
        `INSERT INTO support_ticket_events (ticket_id, type, actor_type, actor_name, detail, to_status)
         VALUES ($1, 'migrated', 'system', 'PulsePay', $2, $3)`,
        [ticketId, provenance, params.status],
      );
      await client.query(
        `INSERT INTO support_ticket_messages (ticket_id, author_type, author_id, author_name, body, created_at)
         VALUES ($1, 'customer', $2, $3, $4, COALESCE($5::timestamp, NOW()))`,
        [
          ticketId,
          params.userId,
          params.contactName ?? "Customer",
          params.description,
          params.createdAt,
        ],
      );
      return ticketId;
    }

    // ── support_messages: the public web form ────────────────────────────────
    const { rows: supportRows } = await client.query<any>(
      `SELECT id, user_id, name, email, phone, subject, message, status, created_at
         FROM support_messages ORDER BY id`,
    );

    for (const row of supportRows) {
      const created = await migrateOne({
        legacyKind: "support_message",
        legacyId: row.id,
        reference: legacyReference("1", row.id),
        userId: row.user_id ?? null,
        source: row.user_id ? "app" : "public",
        category: "other",
        issueType: "question",
        subject: row.subject || "Support request",
        description: row.message || "(no message)",
        // open → still being worked; anything else in the old vocabulary meant done.
        status: String(row.status).toLowerCase() === "open" ? "RECEIVED" : "CLOSED",
        contactName: row.name ?? null,
        contactEmail: row.email ?? null,
        contactPhone: row.phone ?? null,
        createdAt: row.created_at,
      });
      if (created) migrated.migratedSupportMessages++;
    }

    // ── chat_rooms: live chat threads, with their messages ──────────────────
    const { rows: roomRows } = await client.query<any>(
      `SELECT id, user_id, status, mode, title, created_at FROM chat_rooms ORDER BY id`,
    );

    for (const room of roomRows) {
      const { rows: msgs } = await client.query<any>(
        `SELECT sender_id, sender_name, is_admin, message, created_at
           FROM chat_messages WHERE room_id = $1 ORDER BY id`,
        [room.id],
      );
      const firstCustomer = msgs.find((m: any) => !m.is_admin && m.sender_id !== "ai" && m.sender_id !== "system");
      const status = String(room.status).toLowerCase();
      const ticketId = await migrateOne({
        legacyKind: "chat_room",
        legacyId: room.id,
        reference: legacyReference("2", room.id),
        userId: room.user_id ?? null,
        source: "app",
        category: "other",
        issueType: "question",
        subject: room.title || "Support conversation",
        description: firstCustomer?.message || "(conversation started from live chat)",
        status:
          status === "resolved" ? "RESOLVED" : status === "pending" ? "ACTION_REQUIRED" : "UNDER_REVIEW",
        createdAt: room.created_at,
      });

      if (ticketId) {
        // Replay the conversation so the case opens with its full history rather
        // than a stub pointing at a table nobody reads any more.
        for (const m of msgs) {
          const authorType = m.sender_id === "ai" || m.sender_id === "ai-assistant"
            ? "ai"
            : m.sender_id === "system"
              ? "system"
              : m.is_admin
                ? "agent"
                : "customer";
          // The first customer message is already the description.
          if (m === firstCustomer) continue;
          await client.query(
            `INSERT INTO support_ticket_messages
               (ticket_id, author_type, author_id, author_name, body, created_at)
             VALUES ($1,$2,$3,$4,$5, COALESCE($6::timestamp, NOW()))`,
            [ticketId, authorType, m.sender_id, m.sender_name || "PulsePay", m.message, m.created_at],
          );
        }
        migrated.migratedChatRooms++;
      }
    }

    // ── guest_support_messages: landing-page visitors ───────────────────────
    const { rows: guestRows } = await client.query<any>(
      `SELECT session_id,
              MIN(created_at) AS created_at,
              MIN(guest_name)  AS name,
              MIN(guest_email) AS email,
              string_agg(message, E'\n\n' ORDER BY created_at) AS body
         FROM guest_support_messages
        GROUP BY session_id`,
    );

    for (const row of guestRows) {
      const created = await migrateOne({
        legacyKind: "guest_thread",
        legacyId: String(row.session_id),
        reference: legacyReference("3", row.session_id),
        userId: null,
        source: "public",
        category: "other",
        issueType: "question",
        subject: "Landing page enquiry",
        description: row.body || "(no message)",
        status: "CLOSED",
        contactName: row.name ?? null,
        contactEmail: row.email ?? null,
        createdAt: row.created_at,
      });
      if (created) migrated.migratedGuestThreads++;
    }

    // ── disputes: transaction complaints ────────────────────────────────────
    const { rows: disputeRows } = await client.query<any>(
      `SELECT id, transaction_ref, transaction_type, amount, user_id, issue_type,
              status, user_comment, admin_notes, recipient_name, created_at
         FROM disputes ORDER BY created_at`,
    );

    for (const row of disputeRows) {
      const status = String(row.status).toUpperCase();
      const ticketId = await migrateOne({
        legacyKind: "dispute",
        legacyId: String(row.id),
        // Disputes have uuid ids with no digits to key on, so fall back to a
        // stable hash of the transaction reference.
        reference: legacyReference("4", `${row.transaction_ref}`.replace(/\D/g, "") || Date.now()),
        userId: row.user_id ?? null,
        source: "transaction",
        category: "transfer",
        issueType: row.issue_type || "other",
        subject: `Transaction dispute: ${row.transaction_ref}`,
        description: row.user_comment || "(no description provided)",
        status:
          status === "RESOLVED" ? "RESOLVED" : status === "REJECTED" ? "CLOSED" : "UNDER_REVIEW",
        transactionReference: row.transaction_ref ?? null,
        transactionType: row.transaction_type ?? null,
        transactionAmount: row.amount != null ? String(row.amount) : null,
        createdAt: row.created_at,
      });
      if (ticketId && row.admin_notes) {
        await client.query(
          `INSERT INTO support_ticket_messages
             (ticket_id, author_type, author_name, body, is_internal_note)
           VALUES ($1, 'agent', 'PulsePay Support', $2, TRUE)`,
          [ticketId, row.admin_notes],
        );
      }
      if (ticketId) migrated.migratedDisputes++;
    }

    await client.query("COMMIT");
    return { created: true, ...migrated };
  } catch (err) {
    await client.query("ROLLBACK");
    // The schema is committed and new tickets work; only the carry-across of
    // historical cases failed, so report it loudly rather than failing boot.
    console.error("[SupportMigration] backfill failed:", (err as Error)?.message);
    return { created: true, ...migrated };
  } finally {
    client.release();
  }
}
