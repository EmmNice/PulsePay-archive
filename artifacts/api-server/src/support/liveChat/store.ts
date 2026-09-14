/**
 * The live support conversation: sessions, and every message in them.
 *
 * One thread per conversation, carrying the assistant's turns, the customer's turns and — after a
 * takeover — a human agent's, in the same rows and the same order. A takeover is a change of AUTHOR,
 * not a move to a different surface. That is the whole redesign: the previous arrangement sent the
 * agent's reply to a case thread and an email, so a customer in a live chat was told to go and reply
 * to an email to continue talking.
 *
 * ## What this module guarantees
 *
 *   ordering   `seq` is gapless and monotonic per session, allocated under a row lock.
 *   dedup      a retried send with the same `client_token` yields the SAME message, not a second one.
 *   resume     `messagesSince` replays from the database, so recovery never depends on a buffer
 *              surviving in a process that may have been redeployed mid-conversation.
 *   fan-out    every committed message NOTIFYs, inside the transaction, so other instances learn
 *              about it — and only if the insert actually committed.
 *
 * ## No case is created here, on purpose
 *
 * Asking for a human moves a session to WAITING_AGENT. It does not raise a `PP-` case. Cases are the
 * formal record for something that needs tracking and a resolution, and are still created by the
 * raise-a-case flow — only by it.
 */
import { pool } from "../../db.js";

export type SessionStatus = "AI" | "WAITING_AGENT" | "WITH_AGENT" | "CLOSED";
export type ChatAuthor = "customer" | "assistant" | "agent" | "system";

/** The Postgres channel other instances listen on. Payload is deliberately tiny — see `hub.ts`. */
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
    /*
     * The agent's own name is never sent to the customer — support staff are not personally
     * identifiable to the public, the same rule the ticket replies follow. "PulsePay Support" is
     * substituted at the boundary, not stored, so the audit trail keeps who actually typed it.
     */
    authorName: r.author === "agent" ? "PulsePay Support" : (r.author_name ?? null),
    text: r.text,
    createdAt: r.created_at,
  };
}

/** A one-line title from the customer's opening message, for the saved chat list. */
function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 60 ? line : `${line.slice(0, 57)}…`;
}

/**
 * The conversation this customer is currently in, creating one if there is none.
 *
 * "Currently in" means the most recent session that is not CLOSED. A closed session is finished
 * forever — the customer starts a new chat rather than reviving it — so it is never returned here.
 */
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

export async function sessionById(id: number): Promise<ChatSession | null> {
  const { rows } = await pool.query(`SELECT * FROM support_chat_sessions WHERE id = $1`, [id]);
  return rows[0] ? mapSession(rows[0]) : null;
}

/** The customer's saved chats, most recently active first — the Fin-style list. */
export async function sessionsFor(userId: string, limit = 30): Promise<ChatSession[]> {
  const { rows } = await pool.query(
    `SELECT * FROM support_chat_sessions
      WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2`,
    [userId, limit],
  );
  return rows.map(mapSession);
}

/**
 * Messages after `sinceSeq`, oldest first.
 *
 * This is the resume path as well as the initial load: a client that reconnects sends the highest
 * `seq` it holds and receives exactly what it missed. `sinceSeq = 0` is the whole conversation.
 */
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
  /** Supplied by a client so a retried send cannot post twice. */
  clientToken?: string | null;
}

/**
 * Add a message, allocate its position, and tell the other instances.
 *
 * `deduped` is true when this exact send had already been recorded — the caller can then answer 200
 * with the original message instead of creating a second one, which is what makes a retry safe.
 */
export async function appendMessage(
  input: AppendInput,
): Promise<{ message: ChatMessage; deduped: boolean }> {
  const text = input.text.trim();
  if (!text) throw new Error("a message with no text cannot be appended");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Cheap path for the common retry: the row is already there, so no sequence is burned.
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

    /*
     * The allocator. `UPDATE ... RETURNING` takes a row lock on the session, so two concurrent
     * appends to the same conversation are serialised here rather than both reading MAX(seq) and
     * computing the same number. The unique index on (session_id, seq) is the backstop if this is
     * ever bypassed — it fails the send loudly instead of corrupting the order.
     */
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

    /*
     * The list needs something to show. Title comes from the customer's first words and is then left
     * alone — a title that changes as the conversation goes on makes the list unreadable.
     */
    await client.query(
      `UPDATE support_chat_sessions
          SET preview = $2,
              title = COALESCE(title, CASE WHEN $3::text = 'customer' THEN $4::text ELSE NULL END)
        WHERE id = $1`,
      [input.sessionId, text.slice(0, 160), input.author, titleFrom(text)],
    );

    /*
     * NOTIFY inside the transaction, deliberately.
     *
     * Postgres only delivers it on COMMIT, so a rolled-back insert cannot announce a message that
     * does not exist. The payload carries no message text: it is a nudge, and every instance reads
     * the row itself, so a listener can never render content that was not committed — and the 8KB
     * payload ceiling stops being something to think about.
     */
    await client.query(`SELECT pg_notify($1, $2)`, [
      CHAT_NOTIFY_CHANNEL,
      JSON.stringify({ sessionId: input.sessionId, seq }),
    ]);

    await client.query("COMMIT");
    return { message: mapMessage(inserted.rows[0]), deduped: false };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    /*
     * 23505 on the token index means a genuinely simultaneous duplicate — two retries of the same
     * send arriving at once. The winner's row is the answer for both.
     */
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

/**
 * The customer asked for a person.
 *
 * Idempotent: asking twice does not create a second queue entry or move a conversation an agent is
 * already handling. Returns the session as it now stands so the caller can tell the customer where
 * they are.
 */
export async function requestAgent(sessionId: number): Promise<ChatSession | null> {
  const { rows } = await pool.query(
    `UPDATE support_chat_sessions
        SET status = 'WAITING_AGENT', waiting_since = COALESCE(waiting_since, now()), updated_at = now()
      WHERE id = $1 AND status = 'AI'
      RETURNING *`,
    [sessionId],
  );
  if (rows[0]) return mapSession(rows[0]);
  // Already waiting, already with an agent, or closed — all are answers, not failures.
  return sessionById(sessionId);
}

/**
 * An agent picks up a waiting conversation.
 *
 * Conditional on the row still being WAITING_AGENT, in the UPDATE itself: two agents pressing claim
 * in the same second is exactly what this guards, and a read-then-write loses that race.
 */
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

/**
 * "I am at my desk." Stamped by the agent console's own queue poll.
 *
 * Presence is inferred from traffic that already exists rather than from a dedicated heartbeat the
 * client has to remember to send. Nothing new to keep alive, and it cannot drift out of step with
 * whether the console is actually open.
 */
export async function touchAgentPresence(staffId: string, staffName: string): Promise<void> {
  await pool.query(
    `INSERT INTO support_agent_presence (staff_id, staff_name, last_seen_at)
     VALUES ($1, $2, now())
     ON CONFLICT (staff_id)
       DO UPDATE SET last_seen_at = now(), staff_name = EXCLUDED.staff_name`,
    [staffId, staffName],
  );
}

/** How long after their last poll an agent still counts as present. */
export const AGENT_PRESENT_WINDOW_SECONDS = 45;

/**
 * The agent who should get the next conversation, or null when nobody is there.
 *
 * Ordered by who is carrying the least: fewest live chats first, then whoever was given work
 * longest ago. Without the second term a team where everyone has zero chats would hand every new
 * customer to the same person — `staff_id` ordering is stable, which is exactly the wrong kind of
 * stable for distributing work.
 *
 * `AGENT_PRESENT_WINDOW_SECONDS` is deliberately a little over the slowest poll interval, so an
 * agent is not judged absent in the gap between two polls.
 */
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

/**
 * Hand a waiting conversation to whoever is free, without anybody pressing anything.
 *
 * Goes through `claimSession`, so it inherits the conditional UPDATE: if an agent claims the same
 * conversation in the same moment, exactly one of the two wins and the other gets null. Auto-assign
 * is therefore not a second, weaker path to the same state — it is the same path with the button
 * pressed for you.
 *
 * Returns null when nobody is present, and that is the correct outcome rather than a failure: the
 * conversation stays in the queue where it is visible, which is better than being parked on somebody
 * who is not there.
 */
export async function autoAssign(sessionId: number): Promise<ChatSession | null> {
  const agent = await nextAvailableAgent();
  if (!agent) return null;
  const claimed = await claimSession(sessionId, agent.staffId, agent.staffName);
  /*
   * Logged rather than written to the admin audit trail. This runs inside the CUSTOMER's request, so
   * `auditLog(req, …)` would attribute the assignment to the customer — an audit entry naming the
   * wrong actor is worse than none. Who holds the conversation is on the session row either way.
   */
  if (claimed) {
    console.log(`[LiveChat] session ${sessionId} auto-assigned to staff ${agent.staffId}`);
  }
  return claimed;
}

/**
 * Put a conversation back in the queue when the agent holding it has walked away.
 *
 * This is the safety net auto-assignment REQUIRES. Assigning by itself can make things worse: a
 * customer handed to somebody with the console open but nobody in the chair is worse off than one
 * sitting in a visible queue, because nothing is drawing attention to them any more.
 *
 * Released only when all three hold — the agent has said nothing in the conversation, they have not
 * polled for well over the presence window, and the chat is not already finished. An agent who has
 * replied owns it, however long they then take to type; that is a conversation in progress, not an
 * abandoned one.
 *
 * Returns the ids released so the caller can announce the change to anyone watching.
 */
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

/**
 * Finish the conversation. Terminal.
 *
 * There is no reopen, by requirement: a customer whose chat has been closed starts a new one. The
 * WHERE clause refuses to close an already-closed session so a second press cannot rewrite who
 * closed it or when.
 */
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

/** The agent queue: waiting longest first, then the ones being handled. */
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

/** How many are waiting, for a badge. */
export async function queueCounts(): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ status: string; n: string }>(
    `SELECT status, count(*)::text AS n FROM support_chat_sessions GROUP BY status`,
  );
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
