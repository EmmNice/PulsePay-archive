import { afterAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { supportAiCommands } = await import("../../../migrate_support_ai.js");

const pg = new PGlite();

afterAll(async () => pg.close());

async function apply() {
  for (const statement of supportAiCommands()) await pg.query(statement);
}

describe("professional support handover migration", () => {
  it("transforms deployed rows, replaces the default/check/index, and is rerunnable", async () => {
    await pg.exec(`
      CREATE TABLE support_chat_sessions (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR NOT NULL,
        status VARCHAR NOT NULL DEFAULT 'AI'
          CHECK (status IN ('AI','WAITING_AGENT','WITH_AGENT','CLOSED')),
        title TEXT, preview TEXT, next_seq INTEGER NOT NULL DEFAULT 0,
        agent_staff_id VARCHAR, agent_name TEXT, waiting_since TIMESTAMPTZ,
        claimed_at TIMESTAMPTZ, closed_at TIMESTAMPTZ, closed_by VARCHAR,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX support_chat_sessions_queue_idx ON support_chat_sessions(status, waiting_since)
        WHERE status IN ('WAITING_AGENT','WITH_AGENT');
      CREATE TABLE support_chat_messages (
        id SERIAL PRIMARY KEY,
        session_id INTEGER NOT NULL REFERENCES support_chat_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, author VARCHAR NOT NULL,
        author_staff_id VARCHAR, author_name TEXT, text TEXT NOT NULL, client_token VARCHAR,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE support_chat_escalations (
        id SERIAL PRIMARY KEY,
        session_id INTEGER NOT NULL REFERENCES support_chat_sessions(id) ON DELETE CASCADE,
        category VARCHAR NOT NULL DEFAULT 'general',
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
      );
      INSERT INTO support_chat_sessions
        (user_id,status,preview,waiting_since,agent_staff_id,agent_name,claimed_at,closed_at,closed_by)
      VALUES
        ('u-ai','AI','question',NULL,NULL,NULL,NULL,NULL,NULL),
        ('u-wait','WAITING_AGENT','waiting issue',now(),NULL,NULL,NULL,NULL,NULL),
        ('u-human','WITH_AGENT','assigned issue',now(),'staff-1','Ada',now(),NULL,NULL),
        ('u-closed','CLOSED','old issue',now(),'staff-2','Bola',now(),now(),'staff-2');
      INSERT INTO support_chat_messages (session_id,seq,author,text,client_token)
      SELECT id,1,'customer','legacy tokenized question','legacy-customer-token'
        FROM support_chat_sessions WHERE user_id='u-ai';
      INSERT INTO support_chat_messages (session_id,seq,author,text)
      SELECT id,2,'assistant','legacy stored answer'
        FROM support_chat_sessions WHERE user_id='u-ai';
      UPDATE support_chat_sessions SET next_seq=2 WHERE user_id='u-ai';
      INSERT INTO support_chat_escalations
        (session_id, category, reference_details, reference_available, issue_description, reason,
         assigned_staff_id, assigned_staff_name, assigned_at)
      SELECT id, 'transfer', '{"reference":"PP-LEGACY-1"}'::jsonb, TRUE,
             'Legacy referenced issue', 'Legacy handover', NULL, NULL, NULL
        FROM support_chat_sessions WHERE user_id = 'u-wait';
      INSERT INTO support_chat_escalations
        (session_id, category, reference_available, issue_description, reason,
         assigned_staff_id, assigned_staff_name, assigned_at)
      SELECT id, 'account', FALSE, 'Legacy unreferenced issue', 'Legacy handover',
             'staff-1', 'Ada', now()
        FROM support_chat_sessions WHERE user_id = 'u-human';
    `);

    await apply();
    await apply();

    const states = await pg.query<{ user_id: string; status: string }>(
      `SELECT user_id, status FROM support_chat_sessions ORDER BY id`,
    );
    expect(states.rows).toEqual([
      { user_id: "u-ai", status: "AI_ACTIVE" },
      { user_id: "u-wait", status: "ESCALATION_PENDING" },
      { user_id: "u-human", status: "HUMAN_ACTIVE" },
      { user_id: "u-closed", status: "RESOLVED" },
    ]);

    const dossiers = await pg.query<{
      user_id: string;
      assigned_staff_id: string | null;
      resolved_by_staff_id: string | null;
      reference_disposition: string;
    }>(
      `SELECT s.user_id, e.assigned_staff_id, e.resolved_by_staff_id, e.reference_disposition
         FROM support_chat_escalations e JOIN support_chat_sessions s ON s.id = e.session_id
        ORDER BY s.id`,
    );
    expect(dossiers.rows).toEqual([
      { user_id: "u-wait", assigned_staff_id: null, resolved_by_staff_id: null, reference_disposition: "provided" },
      { user_id: "u-human", assigned_staff_id: "staff-1", resolved_by_staff_id: null, reference_disposition: "unknown" },
      { user_id: "u-closed", assigned_staff_id: "staff-2", resolved_by_staff_id: "staff-2", reference_disposition: "unknown" },
    ]);

    const defaultRow = await pg.query<{ column_default: string }>(
      `SELECT column_default FROM information_schema.columns
        WHERE table_name = 'support_chat_sessions' AND column_name = 'status'`,
    );
    expect(defaultRow.rows[0].column_default).toContain("AI_ACTIVE");

    await expect(pg.query(`INSERT INTO support_chat_sessions(user_id,status) VALUES ('bad','AI')`)).rejects.toThrow();
    const fresh = await pg.query<{ status: string }>(`INSERT INTO support_chat_sessions(user_id) VALUES ('fresh') RETURNING status`);
    expect(fresh.rows[0].status).toBe("AI_ACTIVE");

    const index = await pg.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'support_chat_sessions_queue_idx'`,
    );
    expect(index.rows[0].indexdef).toContain("ESCALATION_PENDING");
    expect(index.rows[0].indexdef).toContain("HUMAN_ACTIVE");

    const adopted = await pg.query<{ state: string; result: any }>(
      `SELECT state,result FROM support_chat_customer_turns WHERE client_token='legacy-customer-token'`,
    );
    expect(adopted.rows).toEqual([{ state: "COMPLETED", result: { reply: "legacy stored answer", handover: false } }]);

    const durableTables = await pg.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name IN ('support_chat_customer_turns','support_notification_intents','support_socket_nonces')
        ORDER BY table_name`,
    );
    expect(durableTables.rows.map((row) => row.table_name)).toEqual([
      "support_chat_customer_turns", "support_notification_intents", "support_socket_nonces",
    ]);

    await expect(pg.query(
      `UPDATE support_chat_escalations SET reference_disposition = 'fabricated' WHERE session_id =
       (SELECT id FROM support_chat_sessions WHERE user_id = 'u-wait')`,
    )).rejects.toThrow();

    await expect(pg.query(
      `INSERT INTO support_chat_escalations
         (session_id,issue_description,reason) SELECT id,'duplicate','duplicate' FROM support_chat_sessions WHERE user_id='u-wait'`,
    )).rejects.toThrow();
  }, 60_000);
});
