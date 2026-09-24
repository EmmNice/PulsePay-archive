import { pool } from "./db.js";

export const SUPPORT_AI_TABLES = [
  "support_kb_entries",
  "support_handoffs",
  "support_chat_turns",
  "support_chat_sessions",
  "support_chat_messages",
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
    name: "support_chat_messages_seq_idx",
    breaks:
      "two messages in one conversation could share a position, so the order an agent reads " +
      "would not be the order things were said, and a reconnecting client resuming from a " +
      "sequence number could silently skip one",
  },
  {
    name: "support_chat_messages_token_idx",
    breaks:
      "a send retried after a dropped connection would post the message twice, which reads to " +
      "the agent as the customer repeating themselves",
  },
] as const;

export const SUPPORT_AI_MIGRATION_MARKER =
  "Support AI centre: ensured by migrate_support_ai.ts at boot";

export function supportAiCommands(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS support_kb_entries (
       id            SERIAL PRIMARY KEY,
       question      TEXT NOT NULL,
       answer        TEXT NOT NULL,
       keywords      TEXT NOT NULL DEFAULT '',
       category      VARCHAR,
       is_active     BOOLEAN NOT NULL DEFAULT TRUE,
       priority      INTEGER NOT NULL DEFAULT 0,
       times_served  INTEGER NOT NULL DEFAULT 0,
       created_by    VARCHAR,
       updated_by    VARCHAR,
       created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS support_kb_entries_active_idx
       ON support_kb_entries (is_active, priority DESC)`,

    `CREATE TABLE IF NOT EXISTS support_handoffs (
       id                   SERIAL PRIMARY KEY,
       reference            TEXT NOT NULL,
       user_id              VARCHAR,
       account_number       VARCHAR,
       email                VARCHAR,
       reason               TEXT,
       transcript           TEXT,
       status               VARCHAR NOT NULL DEFAULT 'WAITING',
       claimed_by_admin_id  VARCHAR,
       claimed_at           TIMESTAMPTZ,
       resolved_at          TIMESTAMPTZ,
       resolution_note      TEXT,
       ticket_id            INTEGER,
       created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_handoffs_reference_idx
       ON support_handoffs (reference)`,
    `CREATE INDEX IF NOT EXISTS support_handoffs_status_idx
       ON support_handoffs (status, created_at)`,
    `CREATE INDEX IF NOT EXISTS support_handoffs_account_idx
       ON support_handoffs (account_number)`,
    `CREATE INDEX IF NOT EXISTS support_handoffs_user_idx
       ON support_handoffs (user_id, created_at DESC)`,

    `CREATE TABLE IF NOT EXISTS support_chat_turns (
       id          SERIAL PRIMARY KEY,
       user_id     VARCHAR NOT NULL,
       role        VARCHAR NOT NULL CHECK (role IN ('user', 'assistant')),
       text        TEXT NOT NULL,
       created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS support_chat_turns_user_idx
       ON support_chat_turns (user_id, created_at DESC)`,

    `CREATE TABLE IF NOT EXISTS support_chat_sessions (
       id              SERIAL PRIMARY KEY,
       user_id         VARCHAR NOT NULL,
       status          VARCHAR NOT NULL DEFAULT 'AI'
                       CHECK (status IN ('AI', 'WAITING_AGENT', 'WITH_AGENT', 'CLOSED')),
       title           TEXT,
       preview         TEXT,
       next_seq        INTEGER NOT NULL DEFAULT 0,
       agent_staff_id  VARCHAR,
       agent_name      TEXT,
       waiting_since   TIMESTAMPTZ,
       claimed_at      TIMESTAMPTZ,
       closed_at       TIMESTAMPTZ,
       closed_by       VARCHAR,
       created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS support_chat_sessions_user_idx
       ON support_chat_sessions (user_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS support_chat_sessions_queue_idx
       ON support_chat_sessions (status, waiting_since)
       WHERE status IN ('WAITING_AGENT', 'WITH_AGENT')`,

    `CREATE TABLE IF NOT EXISTS support_agent_presence (
       staff_id      text PRIMARY KEY,
       staff_name    text NOT NULL,
       last_seen_at  timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE TABLE IF NOT EXISTS support_chat_messages (
       id              SERIAL PRIMARY KEY,
       session_id      INTEGER NOT NULL REFERENCES support_chat_sessions(id) ON DELETE CASCADE,
       seq             INTEGER NOT NULL,
       author          VARCHAR NOT NULL
                       CHECK (author IN ('customer', 'assistant', 'agent', 'system')),
       author_staff_id VARCHAR,
       author_name     TEXT,
       text            TEXT NOT NULL,
       client_token    VARCHAR,
       created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_messages_seq_idx
       ON support_chat_messages (session_id, seq)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_messages_token_idx
       ON support_chat_messages (session_id, client_token)
       WHERE client_token IS NOT NULL`,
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

    for (const statement of supportAiCommands()) {
      await client.query(statement);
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
      if (/UNIQUE/i.test(def)) uniqueIndexesVerified.push(idx.name);
      else {
        console.warn(
          `[Support AI migration] ${idx.name} is missing or not UNIQUE — ${idx.breaks}. ` +
            `indexdef: ${def || "(none)"}`,
        );
      }
    }

    for (const table of present) {
      try {
        await client.query(
          `COMMENT ON TABLE ${table} IS '${SUPPORT_AI_MIGRATION_MARKER.replace(/'/g, "''")}'`,
        );
      } catch (err) {
        console.warn(
          `[Support AI migration] could not annotate ${table} (cosmetic, ignored):`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (created.length > 0) console.log(`[Support AI migration] created ${created.join(", ")}`);
    console.log(
      `[Support AI migration] ${present.length}/${SUPPORT_AI_TABLES.length} tables in place ` +
        `(${present.join(", ")}); ${uniqueIndexesVerified.length}/` +
        `${SUPPORT_AI_UNIQUE_INDEXES.length} unique indexes verified.`,
    );

    return { created, present, uniqueIndexesVerified };
  } finally {
    client.release();
  }
}
