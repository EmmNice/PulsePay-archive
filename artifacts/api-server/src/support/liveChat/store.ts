import { pool } from "../../db.js";

export type SessionStatus = "AI" | "WAITING_AGENT" | "WITH_AGENT" | "CLOSED";
export type ChatAuthor = "customer" | "assistant" | "agent" | "system";

export const CHAT_NOTIFY_CHANNEL = "support_chat";

export interface ChatSession {
  id: number;
  userId: string;
  status: SessionStatus;
  title: string | null;
  preview: string | null;
  agentStaffId: string | null;
  agentName: string | null;
  waitingSince: string | null;
  claimedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: number;
  sessionId: number;
  seq: number;
  author: ChatAuthor;
  authorName: string | null;
  text: string;
  createdAt: string;
}

function mapSession(r: any): ChatSession {
  return {
    id: r.id,
    userId: r.user_id,
    status: r.status,
    title: r.title ?? null,
    preview: r.preview ?? null,
    agentStaffId: r.agent_staff_id ?? null,
    agentName: r.agent_name ?? null,
    waitingSince: r.waiting_since ?? null,
    claimedAt: r.claimed_at ?? null,
    closedAt: r.closed_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapMessage(r: any): ChatMessage {
  return {
    id: r.id,
    sessionId: r.session_id,
    seq: r.seq,
    author: r.author,
    authorName: r.author === "agent" ? "PulsePay Support" : (r.author_name ?? null),
    text: r.text,
    createdAt: r.created_at,
  };
}

function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 60 ? line : `${line.slice(0, 57)}…`;
}

export async function openSessionFor(userId: string): Promise<ChatSession> {
  const existing = await pool.query(
    `SELECT * FROM support_chat_sessions
      WHERE user_id = $1 AND status <> 'CLOSED'
      ORDER BY updated_at DESC LIMIT 1`,
    [userId],
  );
  if (existing.rows[0]) return mapSession(existing.rows[0]);

  const created = await pool.query(
    `INSERT INTO support_chat_sessions (user_id, status) VALUES ($1, 'AI') RETURNING *`,
    [userId],
  );
  return mapSession(created.rows[0]);
}

/**
 * Start a brand-new conversation, abandoning whatever the customer had open.
 *
 * `openSessionFor` deliberately reuses an open session, which is right when the app just wants the
 * customer's current chat. "Start a new chat" means the opposite: the customer wants a clean thread.
 * Any non-closed session of theirs is closed first (attributed to the customer), so a fresh AI
 * session is always inserted rather than the old one being handed back — which would make the button
 * look broken.
 *
 * A session already WITH_AGENT is left alone: a customer should not be able to end a live agent
 * conversation from under the agent by opening a new tab. In that one case the current session is
 * returned, and the caller can decide what to show.
 */
export async function startNewSessionFor(userId: string): Promise<ChatSession> {
  const live = await pool.query(
    `SELECT * FROM support_chat_sessions
      WHERE user_id = $1 AND status = 'WITH_AGENT'
      ORDER BY updated_at DESC LIMIT 1`,
    [userId],
  );
  if (live.rows[0]) return mapSession(live.rows[0]);

  await pool.query(
    `UPDATE support_chat_sessions
        SET status = 'CLOSED', closed_at = now(), closed_by = $1, updated_at = now()
      WHERE user_id = $1 AND status <> 'CLOSED'`,
    [userId],
  );

  const created = await pool.query(
    `INSERT INTO support_chat_sessions (user_id, status) VALUES ($1, 'AI') RETURNING *`,
    [userId],
  );
  return mapSession(created.rows[0]);
}

export async function sessionById(id: number): Promise<ChatSession | null> {
  const { rows } = await pool.query(`SELECT * FROM support_chat_sessions WHERE id = $1`, [id]);
  return rows[0] ? mapSession(rows[0]) : null;
}

export async function sessionsFor(userId: string, limit = 30): Promise<ChatSession[]> {
  const { rows } = await pool.query(
    `SELECT * FROM support_chat_sessions
      WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2`,
    [userId, limit],
  );
  return rows.map(mapSession);
}

export async function messagesSince(
  sessionId: number,
  sinceSeq = 0,
  limit = 500,
): Promise<ChatMessage[]> {
  const { rows } = await pool.query(
    `SELECT * FROM support_chat_messages
      WHERE session_id = $1 AND seq > $2
      ORDER BY seq ASC LIMIT $3`,
    [sessionId, sinceSeq, limit],
  );
  return rows.map(mapMessage);
}

export interface AppendInput {
  sessionId: number;
  author: ChatAuthor;
  text: string;
  authorStaffId?: string | null;
  authorName?: string | null;
  clientToken?: string | null;
}

export async function appendMessage(
  input: AppendInput,
): Promise<{ message: ChatMessage; deduped: boolean }> {
  const text = input.text.trim();
  if (!text) throw new Error("a message with no text cannot be appended");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (input.clientToken) {
      const seen = await client.query(
        `SELECT * FROM support_chat_messages WHERE session_id = $1 AND client_token = $2`,
        [input.sessionId, input.clientToken],
      );
      if (seen.rows[0]) {
        await client.query("COMMIT");
        return { message: mapMessage(seen.rows[0]), deduped: true };
      }
    }

    const seqRow = await client.query(
      `UPDATE support_chat_sessions
          SET next_seq = next_seq + 1, updated_at = now()
        WHERE id = $1
        RETURNING next_seq, status`,
      [input.sessionId],
    );
    if (!seqRow.rows[0]) {
      await client.query("ROLLBACK");
      throw new Error(`no such chat session: ${input.sessionId}`);
    }
    const seq: number = seqRow.rows[0].next_seq;

    const inserted = await client.query(
      `INSERT INTO support_chat_messages
         (session_id, seq, author, author_staff_id, author_name, text, client_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        input.sessionId,
        seq,
        input.author,
        input.authorStaffId ?? null,
        input.authorName ?? null,
        text,
        input.clientToken ?? null,
      ],
    );

    await client.query(
      `UPDATE support_chat_sessions
          SET preview = $2,
              title = COALESCE(title, CASE WHEN $3::text = 'customer' THEN $4::text ELSE NULL END)
        WHERE id = $1`,
      [input.sessionId, text.slice(0, 160), input.author, titleFrom(text)],
    );

    await client.query(`SELECT pg_notify($1, $2)`, [
      CHAT_NOTIFY_CHANNEL,
      JSON.stringify({ sessionId: input.sessionId, seq }),
    ]);

    await client.query("COMMIT");
    return { message: mapMessage(inserted.rows[0]), deduped: false };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    if (err?.code === "23505" && input.clientToken) {
      const { rows } = await pool.query(
        `SELECT * FROM support_chat_messages WHERE session_id = $1 AND client_token = $2`,
        [input.sessionId, input.clientToken],
      );
      if (rows[0]) return { message: mapMessage(rows[0]), deduped: true };
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function requestAgent(sessionId: number): Promise<ChatSession | null> {
  const { rows } = await pool.query(
    `UPDATE support_chat_sessions
        SET status = 'WAITING_AGENT', waiting_since = COALESCE(waiting_since, now()), updated_at = now()
      WHERE id = $1 AND status = 'AI'
      RETURNING *`,
    [sessionId],
  );
  if (rows[0]) return mapSession(rows[0]);
  return sessionById(sessionId);
}

export async function claimSession(
  sessionId: number,
  staffId: string,
  staffName: string,
): Promise<ChatSession | null> {
  const { rows } = await pool.query(
    `UPDATE support_chat_sessions
        SET status = 'WITH_AGENT', agent_staff_id = $2, agent_name = $3,
            claimed_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'WAITING_AGENT'
      RETURNING *`,
    [sessionId, staffId, staffName],
  );
  return rows[0] ? mapSession(rows[0]) : null;
}

export async function touchAgentPresence(staffId: string, staffName: string): Promise<void> {
  await pool.query(
    `INSERT INTO support_agent_presence (staff_id, staff_name, last_seen_at)
     VALUES ($1, $2, now())
     ON CONFLICT (staff_id)
       DO UPDATE SET last_seen_at = now(), staff_name = EXCLUDED.staff_name`,
    [staffId, staffName],
  );
}

export const AGENT_PRESENT_WINDOW_SECONDS = 45;

export async function nextAvailableAgent(): Promise<{ staffId: string; staffName: string } | null> {
  const { rows } = await pool.query<{ staff_id: string; staff_name: string }>(
    `SELECT p.staff_id, p.staff_name
       FROM support_agent_presence p
       LEFT JOIN support_chat_sessions s
         ON s.agent_staff_id = p.staff_id AND s.status = 'WITH_AGENT'
      WHERE p.last_seen_at > now() - ($1 || ' seconds')::interval
      GROUP BY p.staff_id, p.staff_name
      ORDER BY COUNT(s.id) ASC, MAX(s.claimed_at) ASC NULLS FIRST
      LIMIT 1`,
    [String(AGENT_PRESENT_WINDOW_SECONDS)],
  );
  return rows[0] ? { staffId: rows[0].staff_id, staffName: rows[0].staff_name } : null;
}

export async function autoAssign(sessionId: number): Promise<ChatSession | null> {
  const agent = await nextAvailableAgent();
  if (!agent) return null;
  const claimed = await claimSession(sessionId, agent.staffId, agent.staffName);
  if (claimed) {
    console.log(`[LiveChat] session ${sessionId} auto-assigned to staff ${agent.staffId}`);
  }
  return claimed;
}

export async function releaseAbandoned(idleSeconds = 180): Promise<number[]> {
  const { rows } = await pool.query<{ id: number }>(
    `UPDATE support_chat_sessions s
        SET status = 'WAITING_AGENT', agent_staff_id = NULL, agent_name = NULL,
            claimed_at = NULL, waiting_since = COALESCE(s.waiting_since, now()), updated_at = now()
      WHERE s.status = 'WITH_AGENT'
        AND NOT EXISTS (
          SELECT 1 FROM support_chat_messages m
           WHERE m.session_id = s.id AND m.author = 'agent'
        )
        AND NOT EXISTS (
          SELECT 1 FROM support_agent_presence p
           WHERE p.staff_id = s.agent_staff_id
             AND p.last_seen_at > now() - ($1 || ' seconds')::interval
        )
      RETURNING s.id`,
    [String(idleSeconds)],
  );
  return rows.map((r) => r.id);
}

export async function closeSession(sessionId: number, closedBy: string): Promise<ChatSession | null> {
  const { rows } = await pool.query(
    `UPDATE support_chat_sessions
        SET status = 'CLOSED', closed_at = now(), closed_by = $2, updated_at = now()
      WHERE id = $1 AND status <> 'CLOSED'
      RETURNING *`,
    [sessionId, closedBy],
  );
  return rows[0] ? mapSession(rows[0]) : null;
}

export async function agentQueue(limit = 100): Promise<(ChatSession & { unreadFromCustomer: number })[]> {
  const { rows } = await pool.query(
    `SELECT s.*,
            (SELECT count(*) FROM support_chat_messages m
              WHERE m.session_id = s.id AND m.author = 'customer'
                AND (s.claimed_at IS NULL OR m.created_at > s.claimed_at))::int AS unread_from_customer
       FROM support_chat_sessions s
      WHERE s.status IN ('WAITING_AGENT', 'WITH_AGENT')
      ORDER BY CASE s.status WHEN 'WAITING_AGENT' THEN 0 ELSE 1 END,
               s.waiting_since ASC NULLS LAST
      LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ ...mapSession(r), unreadFromCustomer: r.unread_from_customer ?? 0 }));
}

export async function queueCounts(): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ status: string; n: string }>(
    `SELECT status, count(*)::text AS n FROM support_chat_sessions GROUP BY status`,
  );
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
