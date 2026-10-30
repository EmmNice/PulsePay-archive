import { pool } from "./db.js";

export const SUPPORT_AI_TABLES = [
  "support_kb_entries",
  "support_handoffs",
  "support_chat_turns",
  "support_chat_sessions",
  "support_chat_escalations",
  "support_chat_messages",
  "support_chat_customer_turns",
  "support_notification_intents",
  "support_socket_nonces",
  "support_agent_presence",
] as const;

export const SUPPORT_AI_UNIQUE_INDEXES = [
  {
    name: "support_handoffs_reference_idx",
    breaks:
      "the reference a customer quotes would stop being unique, so an agent searching for it " +
      "could open the wrong person's request",
  },
  {
    name: "support_chat_escalations_session_idx",
    breaks:
      "one conversation could have competing escalation records instead of one authoritative handover dossier",
  },
  {
    name: "support_chat_messages_seq_idx",
    breaks:
      "two messages in one conversation could share a position, so reconnecting clients could skip one",
  },
  {
    name: "support_chat_messages_token_idx",
    breaks: "a retried send could post the same message twice",
  },
  {
    name: "support_chat_customer_turns_token_idx",
    breaks: "two workers could process one logical customer turn",
  },
  {
    name: "support_notification_intents_dedupe_idx",
    breaks: "one support state transition could notify a customer more than once",
  },
] as const;

export const SUPPORT_AI_MIGRATION_MARKER =
  "Support AI centre: ensured by migrate_support_ai.ts at boot";

/**
 * Additive, rerunnable support schema evolution. The session status is the only mutable workflow
 * state; support_chat_escalations stores the durable handover dossier and assignment/resolution
 * metadata, but intentionally has no competing status column.
 */
export function supportAiCommands(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS support_kb_entries (
       id SERIAL PRIMARY KEY, question TEXT NOT NULL, answer TEXT NOT NULL,
       keywords TEXT NOT NULL DEFAULT '', category VARCHAR, is_active BOOLEAN NOT NULL DEFAULT TRUE,
       priority INTEGER NOT NULL DEFAULT 0, times_served INTEGER NOT NULL DEFAULT 0,
       created_by VARCHAR, updated_by VARCHAR,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS support_kb_entries_active_idx
       ON support_kb_entries (is_active, priority DESC)`,
    // Training documents (PDF, Word, text). Each is split into sections stored as KB entries.
    `CREATE TABLE IF NOT EXISTS support_kb_documents (
       id SERIAL PRIMARY KEY, title TEXT NOT NULL, filename TEXT NOT NULL, kind VARCHAR NOT NULL,
       bytes INTEGER NOT NULL DEFAULT 0, chars INTEGER NOT NULL DEFAULT 0, sections INTEGER NOT NULL DEFAULT 0,
       category VARCHAR, is_active BOOLEAN NOT NULL DEFAULT TRUE, created_by VARCHAR,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `ALTER TABLE support_kb_entries ADD COLUMN IF NOT EXISTS document_id INTEGER`,
    `CREATE INDEX IF NOT EXISTS support_kb_entries_document_idx ON support_kb_entries (document_id)`,

    `CREATE TABLE IF NOT EXISTS support_handoffs (
       id SERIAL PRIMARY KEY, reference TEXT NOT NULL, user_id VARCHAR, account_number VARCHAR,
       email VARCHAR, reason TEXT, transcript TEXT, status VARCHAR NOT NULL DEFAULT 'WAITING',
       claimed_by_admin_id VARCHAR, claimed_at TIMESTAMPTZ, resolved_at TIMESTAMPTZ,
       resolution_note TEXT, ticket_id INTEGER,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_handoffs_reference_idx ON support_handoffs (reference)`,
    `CREATE INDEX IF NOT EXISTS support_handoffs_status_idx ON support_handoffs (status, created_at)`,
    `CREATE INDEX IF NOT EXISTS support_handoffs_account_idx ON support_handoffs (account_number)`,
    `CREATE INDEX IF NOT EXISTS support_handoffs_user_idx ON support_handoffs (user_id, created_at DESC)`,

    `CREATE TABLE IF NOT EXISTS support_chat_turns (
       id SERIAL PRIMARY KEY, user_id VARCHAR NOT NULL,
       role VARCHAR NOT NULL CHECK (role IN ('user', 'assistant')),
       text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS support_chat_turns_user_idx ON support_chat_turns (user_id, created_at DESC)`,

    `CREATE TABLE IF NOT EXISTS support_chat_sessions (
       id SERIAL PRIMARY KEY, user_id VARCHAR NOT NULL,
       status VARCHAR NOT NULL DEFAULT 'AI_ACTIVE'
              CHECK (status IN ('AI_ACTIVE', 'ESCALATION_PENDING', 'HUMAN_ACTIVE', 'RESOLVED')),
       title TEXT, preview TEXT, next_seq INTEGER NOT NULL DEFAULT 0,
       triage_state JSONB NOT NULL DEFAULT '{}'::jsonb,
       agent_staff_id VARCHAR, agent_name TEXT, waiting_since TIMESTAMPTZ,
       claimed_at TIMESTAMPTZ, closed_at TIMESTAMPTZ, closed_by VARCHAR,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `ALTER TABLE support_chat_sessions
       ADD COLUMN IF NOT EXISTS triage_state JSONB NOT NULL DEFAULT '{}'::jsonb`,
    // Existing deployments still carry the original default and generated CHECK name. Drop every
    // CHECK that constrains status before transforming rows, without assuming its generated name.
    `ALTER TABLE support_chat_sessions ALTER COLUMN status DROP DEFAULT`,
    `ALTER TABLE support_chat_sessions ADD COLUMN IF NOT EXISTS agent_photo_url text`,
    // The department a chat is with (support/departments.ts). NULL is Customer Support.
    `ALTER TABLE support_chat_sessions ADD COLUMN IF NOT EXISTS department text`,
    `DO $$
       DECLARE constraint_name text;
       BEGIN
         FOR constraint_name IN
           SELECT c.conname
             FROM pg_constraint c
             JOIN pg_class t ON t.oid = c.conrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE t.relname = 'support_chat_sessions'
              AND n.nspname = current_schema()
              AND c.contype = 'c'
              AND pg_get_constraintdef(c.oid) ILIKE '%status%'
         LOOP
           EXECUTE format('ALTER TABLE support_chat_sessions DROP CONSTRAINT %I', constraint_name);
         END LOOP;
       END $$`,
    `UPDATE support_chat_sessions
        SET status = CASE status
          WHEN 'AI' THEN 'AI_ACTIVE'
          WHEN 'WAITING_AGENT' THEN 'ESCALATION_PENDING'
          WHEN 'WITH_AGENT' THEN 'HUMAN_ACTIVE'
          WHEN 'CLOSED' THEN 'RESOLVED'
          ELSE status
        END
      WHERE status IN ('AI', 'WAITING_AGENT', 'WITH_AGENT', 'CLOSED')`,
    `ALTER TABLE support_chat_sessions ALTER COLUMN status SET DEFAULT 'AI_ACTIVE'`,
    `ALTER TABLE support_chat_sessions
       ADD CONSTRAINT support_chat_sessions_status_check
       CHECK (status IN ('AI_ACTIVE', 'ESCALATION_PENDING', 'HUMAN_ACTIVE', 'RESOLVED'))`,
    `CREATE INDEX IF NOT EXISTS support_chat_sessions_user_idx
       ON support_chat_sessions (user_id, updated_at DESC)`,
    `DROP INDEX IF EXISTS support_chat_sessions_queue_idx`,
    `CREATE INDEX support_chat_sessions_queue_idx
       ON support_chat_sessions (status, waiting_since)
       WHERE status IN ('ESCALATION_PENDING', 'HUMAN_ACTIVE')`,

    `CREATE TABLE IF NOT EXISTS support_chat_escalations (
       id SERIAL PRIMARY KEY,
       session_id INTEGER NOT NULL REFERENCES support_chat_sessions(id) ON DELETE CASCADE,
       category VARCHAR NOT NULL DEFAULT 'general',
       reference_disposition VARCHAR NOT NULL DEFAULT 'unknown'
                             CHECK (reference_disposition IN ('unknown', 'provided', 'unavailable', 'not_applicable')),
       reference_details JSONB,
       reference_available BOOLEAN NOT NULL DEFAULT FALSE,
       issue_description TEXT NOT NULL,
       troubleshooting_context TEXT,
       summary TEXT,
       missing_information TEXT,
       reason TEXT NOT NULL,
       priority VARCHAR NOT NULL DEFAULT 'NORMAL'
                CHECK (priority IN ('LOW', 'NORMAL', 'HIGH', 'URGENT')),
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       escalated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       assigned_staff_id VARCHAR,
       assigned_staff_name TEXT,
       assigned_at TIMESTAMPTZ,
       resolved_at TIMESTAMPTZ,
       resolved_by_staff_id VARCHAR,
       resolved_by_staff_name TEXT,
       resolution_code VARCHAR,
       resolution_notes TEXT,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `ALTER TABLE support_chat_escalations
       ADD COLUMN IF NOT EXISTS reference_disposition VARCHAR NOT NULL DEFAULT 'unknown'`,
    `UPDATE support_chat_escalations
        SET reference_disposition = CASE WHEN reference_available THEN 'provided' ELSE 'unknown' END
      WHERE reference_disposition NOT IN ('unknown', 'provided', 'unavailable', 'not_applicable')
         OR (reference_disposition = 'unknown' AND reference_available)`,
    `DO $$
       BEGIN
         IF NOT EXISTS (
           SELECT 1 FROM pg_constraint c
           JOIN pg_class t ON t.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE c.conname = 'support_chat_escalations_reference_disposition_check'
             AND t.relname = 'support_chat_escalations'
             AND n.nspname = current_schema()
         ) THEN
           ALTER TABLE support_chat_escalations
             ADD CONSTRAINT support_chat_escalations_reference_disposition_check
             CHECK (reference_disposition IN ('unknown', 'provided', 'unavailable', 'not_applicable'));
         END IF;
       END $$`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_escalations_session_idx
       ON support_chat_escalations (session_id)`,
    `CREATE INDEX IF NOT EXISTS support_chat_escalations_priority_idx
       ON support_chat_escalations (priority, escalated_at)`,

    // Backfill a minimal dossier for rows deployed in the old waiting/assigned states. This is
    // deterministic and idempotent; richer AI triage data can subsequently fill the nullable fields.
    `INSERT INTO support_chat_escalations
       (session_id, category, reference_available, issue_description, reason, priority,
        created_at, escalated_at, assigned_staff_id, assigned_staff_name, assigned_at,
        resolved_at, resolved_by_staff_id, updated_at)
     SELECT s.id, 'general', FALSE,
            COALESCE(NULLIF(s.preview, ''), 'Support conversation escalated before handover migration'),
            'Migrated professional support handover', 'NORMAL',
            s.created_at, COALESCE(s.waiting_since, s.created_at),
            s.agent_staff_id, s.agent_name, s.claimed_at,
            CASE WHEN s.status = 'RESOLVED' AND s.waiting_since IS NOT NULL THEN s.closed_at ELSE NULL END,
            CASE WHEN s.status = 'RESOLVED' AND s.waiting_since IS NOT NULL THEN s.closed_by ELSE NULL END,
            s.updated_at
       FROM support_chat_sessions s
      WHERE (s.status IN ('ESCALATION_PENDING', 'HUMAN_ACTIVE')
             OR (s.status = 'RESOLVED' AND s.waiting_since IS NOT NULL))
     ON CONFLICT (session_id) DO NOTHING`,

    `CREATE TABLE IF NOT EXISTS support_agent_presence (
       staff_id TEXT PRIMARY KEY, staff_name TEXT NOT NULL,
       last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE TABLE IF NOT EXISTS support_chat_messages (
       id SERIAL PRIMARY KEY,
       session_id INTEGER NOT NULL REFERENCES support_chat_sessions(id) ON DELETE CASCADE,
       seq INTEGER NOT NULL,
       author VARCHAR NOT NULL CHECK (author IN ('customer', 'assistant', 'agent', 'system')),
       author_staff_id VARCHAR, author_name TEXT, text TEXT NOT NULL, client_token VARCHAR,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_messages_seq_idx
       ON support_chat_messages (session_id, seq)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_messages_token_idx
       ON support_chat_messages (session_id, client_token) WHERE client_token IS NOT NULL`,

    `CREATE TABLE IF NOT EXISTS support_chat_customer_turns (
       id SERIAL PRIMARY KEY,
       session_id INTEGER NOT NULL REFERENCES support_chat_sessions(id) ON DELETE CASCADE,
       client_token VARCHAR NOT NULL,
       message_id INTEGER NOT NULL REFERENCES support_chat_messages(id) ON DELETE CASCADE,
       state VARCHAR NOT NULL DEFAULT 'PENDING'
             CHECK (state IN ('PENDING', 'PROCESSING', 'COMPLETED')),
       claim_id VARCHAR, claimed_at TIMESTAMPTZ, attempts INTEGER NOT NULL DEFAULT 0,
       result JSONB, last_error TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       completed_at TIMESTAMPTZ
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_customer_turns_token_idx
       ON support_chat_customer_turns (session_id, client_token)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_customer_turns_message_idx
       ON support_chat_customer_turns (message_id)`,
    `CREATE INDEX IF NOT EXISTS support_chat_customer_turns_recovery_idx
       ON support_chat_customer_turns (state, claimed_at) WHERE state <> 'COMPLETED'`,
    // Adopt client tokens written by the previous release. If an assistant response or handover
    // already followed the message, freeze that result; otherwise leave the turn resumable.
    `INSERT INTO support_chat_customer_turns
       (session_id, client_token, message_id, state, result, completed_at)
     SELECT m.session_id, m.client_token, m.id,
            CASE WHEN next_reply.id IS NOT NULL OR e.id IS NOT NULL OR s.status IN ('HUMAN_ACTIVE','RESOLVED')
                 THEN 'COMPLETED' ELSE 'PENDING' END,
            CASE WHEN next_reply.id IS NOT NULL OR e.id IS NOT NULL OR s.status IN ('HUMAN_ACTIVE','RESOLVED')
                 THEN jsonb_strip_nulls(jsonb_build_object(
                   'reply', next_reply.text,
                   'handover', (e.id IS NOT NULL)
                 )) ELSE NULL END,
            CASE WHEN next_reply.id IS NOT NULL OR e.id IS NOT NULL OR s.status IN ('HUMAN_ACTIVE','RESOLVED')
                 THEN now() ELSE NULL END
       FROM support_chat_messages m
       JOIN support_chat_sessions s ON s.id = m.session_id
       LEFT JOIN LATERAL (
         SELECT a.id, a.text FROM support_chat_messages a
          WHERE a.session_id = m.session_id AND a.author = 'assistant' AND a.seq > m.seq
            AND NOT EXISTS (
              SELECT 1 FROM support_chat_messages later_customer
               WHERE later_customer.session_id = m.session_id AND later_customer.author = 'customer'
                 AND later_customer.seq > m.seq AND later_customer.seq < a.seq
            )
          ORDER BY a.seq LIMIT 1
       ) next_reply ON TRUE
       LEFT JOIN support_chat_escalations e
         ON e.session_id = m.session_id AND e.escalated_at >= m.created_at
      WHERE m.author = 'customer' AND m.client_token IS NOT NULL
     ON CONFLICT (session_id, client_token) DO NOTHING`,

    `CREATE TABLE IF NOT EXISTS support_notification_intents (
       id SERIAL PRIMARY KEY, dedupe_key VARCHAR NOT NULL, user_id VARCHAR NOT NULL,
       title TEXT NOT NULL, body TEXT NOT NULL, notification_type VARCHAR NOT NULL DEFAULT 'info',
       channel_id VARCHAR NOT NULL DEFAULT 'general', data JSONB NOT NULL DEFAULT '{}'::jsonb,
       action_type VARCHAR, action_target TEXT, action_label TEXT,
       state VARCHAR NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'PROCESSING', 'DELIVERED')),
       attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       claim_id VARCHAR, claimed_at TIMESTAMPTZ, last_error TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       delivered_at TIMESTAMPTZ
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_notification_intents_dedupe_idx
       ON support_notification_intents (dedupe_key)`,
    `CREATE INDEX IF NOT EXISTS support_notification_intents_due_idx
       ON support_notification_intents (state, next_attempt_at) WHERE state <> 'DELIVERED'`,

    `CREATE TABLE IF NOT EXISTS support_socket_nonces (
       nonce VARCHAR PRIMARY KEY, purpose VARCHAR NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
       consumed_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS support_socket_nonces_expiry_idx ON support_socket_nonces (expires_at)`,
  ];
}

export interface SupportAiMigrationResult {
  created: string[];
  present: string[];
  uniqueIndexesVerified: string[];
}

export async function runSupportAiMigration(): Promise<SupportAiMigrationResult> {
  const client = await pool.connect();
  try {
    const before = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
      [[...SUPPORT_AI_TABLES]],
    );
    const already = new Set(before.rows.map((r) => r.table_name));

    await client.query("BEGIN");
    try {
      for (const statement of supportAiCommands()) await client.query(statement);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    const after = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
      [[...SUPPORT_AI_TABLES]],
    );
    const present = after.rows.map((r) => r.table_name).sort();
    const created = present.filter((t) => !already.has(t));

    const uniqueIndexesVerified: string[] = [];
    for (const idx of SUPPORT_AI_UNIQUE_INDEXES) {
      const found = await client.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = $1`,
        [idx.name],
      );
      const def = found.rows[0]?.indexdef ?? "";
      if (!/UNIQUE/i.test(def)) {
        throw new Error(`${idx.name} is missing or not UNIQUE — ${idx.breaks}`);
      }
      uniqueIndexesVerified.push(idx.name);
    }

    for (const table of present) {
      await client.query(
        `COMMENT ON TABLE ${table} IS '${SUPPORT_AI_MIGRATION_MARKER.replace(/'/g, "''")}'`,
      );
    }

    if (created.length > 0) console.log(`[Support AI migration] created ${created.join(", ")}`);
    console.log(
      `[Support AI migration] ${present.length}/${SUPPORT_AI_TABLES.length} tables in place; ` +
        `${uniqueIndexesVerified.length}/${SUPPORT_AI_UNIQUE_INDEXES.length} unique indexes verified.`,
    );
    return { created, present, uniqueIndexesVerified };
  } finally {
    client.release();
  }
}
