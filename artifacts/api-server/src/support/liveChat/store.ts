import { pool } from "../../db.js";
import {
  escalationSnapshot,
  normaliseTriage,
  redactSupportText,
  type ReferenceDisposition,
  type TriageState,
} from "./triage.js";

export type SessionStatus = "AI_ACTIVE" | "ESCALATION_PENDING" | "HUMAN_ACTIVE" | "RESOLVED";
export type ChatAuthor = "customer" | "assistant" | "agent" | "system";
export type EscalationPriority = "LOW" | "NORMAL" | "HIGH" | "URGENT";

export const CHAT_NOTIFY_CHANNEL = "support_chat";

export class ChatStateError extends Error {
  constructor(
    readonly code: "CHAT_NOT_FOUND" | "CHAT_RESOLVED" | "INVALID_CHAT_STATE" | "NOT_CHAT_OWNER",
    message: string,
  ) {
    super(message);
    this.name = "ChatStateError";
  }
}

export interface ChatSession {
  id: number;
  userId: string;
  status: SessionStatus;
  title: string | null;
  preview: string | null;
  triageState: TriageState;
  agentStaffId: string | null;
  agentPhotoUrl: string | null;
  agentName: string | null;
  waitingSince: string | null;
  claimedAt: string | null;
  closedAt: string | null;
  /** The department the chat is with (support/departments.ts). NULL is Customer Support. */
  department: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatEscalation {
  id: number;
  sessionId: number;
  category: string;
  referenceDisposition: ReferenceDisposition;
  referenceDetails: Record<string, unknown> | null;
  referenceAvailable: boolean;
  issueDescription: string;
  troubleshootingContext: string | null;
  summary: string | null;
  missingInformation: string | null;
  reason: string;
  priority: EscalationPriority;
  createdAt: string;
  escalatedAt: string;
  assignedStaffId: string | null;
  assignedStaffName: string | null;
  assignedAt: string | null;
  resolvedAt: string | null;
  resolvedByStaffId: string | null;
  resolvedByStaffName: string | null;
  resolutionCode: string | null;
  resolutionNotes: string | null;
  updatedAt: string;
}

export interface ChatMessage {
  id: number;
  sessionId: number;
  seq: number;
  author: ChatAuthor;
  authorStaffId: string | null;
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
    triageState: normaliseTriage(r.triage_state),
    agentStaffId: r.agent_staff_id ?? null,
    agentPhotoUrl: r.agent_photo_url ?? null,
    agentName: r.agent_name ?? null,
    waitingSince: r.waiting_since ?? null,
    claimedAt: r.claimed_at ?? null,
    closedAt: r.closed_at ?? null,
    department: r.department ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapEscalation(r: any): ChatEscalation {
  return {
    id: r.escalation_id ?? r.id,
    sessionId: r.escalation_session_id ?? r.session_id,
    category: r.category ?? r.escalation_category,
    referenceDisposition: r.reference_disposition ?? r.escalation_reference_disposition
      ?? ((r.reference_available ?? r.escalation_reference_available) ? "provided" : "unknown"),
    referenceDetails: r.reference_details ?? r.escalation_reference_details ?? null,
    referenceAvailable: r.reference_available ?? r.escalation_reference_available ?? false,
    issueDescription: r.issue_description ?? r.escalation_issue_description,
    troubleshootingContext: r.troubleshooting_context ?? r.escalation_troubleshooting_context ?? null,
    summary: r.summary ?? r.escalation_summary ?? null,
    missingInformation: r.missing_information ?? r.escalation_missing_information ?? null,
    reason: r.reason ?? r.escalation_reason,
    priority: r.priority ?? r.escalation_priority,
    createdAt: r.escalation_created_at ?? r.created_at,
    escalatedAt: r.escalation_escalated_at ?? r.escalated_at,
    assignedStaffId: r.assigned_staff_id ?? r.escalation_assigned_staff_id ?? null,
    assignedStaffName: r.assigned_staff_name ?? r.escalation_assigned_staff_name ?? null,
    assignedAt: r.assigned_at ?? r.escalation_assigned_at ?? null,
    resolvedAt: r.resolved_at ?? r.escalation_resolved_at ?? null,
    resolvedByStaffId: r.resolved_by_staff_id ?? r.escalation_resolved_by_staff_id ?? null,
    resolvedByStaffName: r.resolved_by_staff_name ?? r.escalation_resolved_by_staff_name ?? null,
    resolutionCode: r.resolution_code ?? r.escalation_resolution_code ?? null,
    resolutionNotes: r.resolution_notes ?? r.escalation_resolution_notes ?? null,
    updatedAt: r.escalation_updated_at ?? r.updated_at,
  };
}

function mapMessage(r: any): ChatMessage {
  return {
    id: r.id,
    sessionId: r.session_id,
    seq: r.seq,
    author: r.author,
    authorStaffId: r.author_staff_id ?? null,
    authorName: r.author_name ?? null,
    text: r.text,
    createdAt: r.created_at,
  };
}

function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 60 ? line : `${line.slice(0, 57)}…`;
}

async function notify(client: any, sessionId: number, payload: Record<string, unknown>): Promise<void> {
  await client.query(`SELECT pg_notify($1, $2)`, [
    CHAT_NOTIFY_CHANNEL,
    JSON.stringify({ sessionId, ...payload }),
  ]);
}

async function insertNotificationIntent(
  client: any,
  input: {
    dedupeKey: string;
    userId: string;
    title: string;
    body: string;
    status: SessionStatus;
    agentName?: string | null;
    sessionId: number;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO support_notification_intents
       (dedupe_key, user_id, title, body, data, action_type, action_target, action_label)
     VALUES ($1,$2,$3,$4,$5::jsonb,'INTERNAL_ROUTE',$6,'Open chat')
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [
      input.dedupeKey,
      input.userId,
      input.title,
      input.body,
      JSON.stringify({
        route: "support-chat",
        sessionId: input.sessionId,
        status: input.status,
        ...(input.agentName ? { agentName: input.agentName } : {}),
      }),
      `/support/chat/${input.sessionId}`,
    ],
  );
}

export async function openSessionFor(userId: string): Promise<ChatSession> {
  const existing = await pool.query(
    `SELECT * FROM support_chat_sessions
      WHERE user_id = $1 AND status <> 'RESOLVED'
      ORDER BY updated_at DESC LIMIT 1`,
    [userId],
  );
  if (existing.rows[0]) return mapSession(existing.rows[0]);
  const created = await pool.query(
    `INSERT INTO support_chat_sessions (user_id, status) VALUES ($1, 'AI_ACTIVE') RETURNING *`,
    [userId],
  );
  return mapSession(created.rows[0]);
}

export async function startNewSessionFor(userId: string): Promise<ChatSession> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const live = await client.query(
      `SELECT * FROM support_chat_sessions
        WHERE user_id = $1 AND status = 'HUMAN_ACTIVE'
        ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
      [userId],
    );
    if (live.rows[0]) {
      await client.query("COMMIT");
      return mapSession(live.rows[0]);
    }
    const resolved = await client.query(
      `UPDATE support_chat_sessions
          SET status = 'RESOLVED', closed_at = now(), closed_by = $1, updated_at = now()
        WHERE user_id = $1 AND status IN ('AI_ACTIVE', 'ESCALATION_PENDING')
        RETURNING id`,
      [userId],
    );
    if (resolved.rows.length) {
      await client.query(
        `UPDATE support_chat_escalations
            SET resolved_at = COALESCE(resolved_at, now()), resolution_code = COALESCE(resolution_code, 'CUSTOMER_NEW_CHAT'),
                resolution_notes = COALESCE(resolution_notes, 'Customer started a new conversation'), updated_at = now()
          WHERE session_id = ANY($1)`,
        [resolved.rows.map((r: any) => r.id)],
      );
    }
    const created = await client.query(
      `INSERT INTO support_chat_sessions (user_id, status) VALUES ($1, 'AI_ACTIVE') RETURNING *`,
      [userId],
    );
    await client.query("COMMIT");
    return mapSession(created.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function sessionById(id: number): Promise<ChatSession | null> {
  const { rows } = await pool.query(`SELECT * FROM support_chat_sessions WHERE id = $1`, [id]);
  return rows[0] ? mapSession(rows[0]) : null;
}

export async function updateTriage(
  sessionId: number,
  update: TriageState | ((current: TriageState) => TriageState),
  allowedStatuses?: readonly SessionStatus[],
): Promise<TriageState> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(`SELECT * FROM support_chat_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    if (!locked.rows[0]) throw new ChatStateError("CHAT_NOT_FOUND", "Unknown conversation.");
    if (allowedStatuses && !allowedStatuses.includes(locked.rows[0].status)) {
      throw new ChatStateError("INVALID_CHAT_STATE", "Triage collection is no longer active.");
    }
    const current = normaliseTriage(locked.rows[0].triage_state);
    const next = normaliseTriage(typeof update === "function" ? update(current) : update);
    await client.query(
      `UPDATE support_chat_sessions SET triage_state = $2::jsonb, updated_at = now() WHERE id = $1`,
      [sessionId, JSON.stringify(next)],
    );
    await client.query("COMMIT");
    return next;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function escalationForSession(sessionId: number): Promise<ChatEscalation | null> {
  const { rows } = await pool.query(
    `SELECT * FROM support_chat_escalations WHERE session_id = $1`,
    [sessionId],
  );
  return rows[0] ? mapEscalation(rows[0]) : null;
}

export async function sessionsFor(userId: string, limit = 30): Promise<ChatSession[]> {
  const { rows } = await pool.query(
    `SELECT * FROM support_chat_sessions WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2`,
    [userId, limit],
  );
  return rows.map(mapSession);
}

export async function messagesSince(sessionId: number, sinceSeq = 0, limit = 500): Promise<ChatMessage[]> {
  const { rows } = await pool.query(
    `SELECT * FROM support_chat_messages
      WHERE session_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3`,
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

async function insertMessage(client: any, input: AppendInput): Promise<ChatMessage> {
  const safeText = redactSupportText(input.text);
  if (!safeText) throw new Error("a message with no text cannot be appended");
  const seqRow = await client.query(
    `UPDATE support_chat_sessions SET next_seq = next_seq + 1, updated_at = now()
      WHERE id = $1 RETURNING next_seq`,
    [input.sessionId],
  );
  if (!seqRow.rows[0]) throw new ChatStateError("CHAT_NOT_FOUND", "Unknown conversation.");
  const seq: number = seqRow.rows[0].next_seq;
  const inserted = await client.query(
    `INSERT INTO support_chat_messages
       (session_id, seq, author, author_staff_id, author_name, text, client_token)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [input.sessionId, seq, input.author, input.authorStaffId ?? null, input.authorName ?? null,
      safeText, input.clientToken ?? null],
  );
  await client.query(
    `UPDATE support_chat_sessions
        SET preview = $2,
            title = COALESCE(title, CASE WHEN $3::text = 'customer' THEN $4::text ELSE NULL END)
      WHERE id = $1`,
    [input.sessionId, safeText.slice(0, 160), input.author, titleFrom(safeText)],
  );
  await notify(client, input.sessionId, { seq });
  return mapMessage(inserted.rows[0]);
}

function assertMessageAllowed(session: ChatSession, input: AppendInput): void {
  if (session.status === "RESOLVED" && input.author !== "system") {
    throw new ChatStateError("CHAT_RESOLVED", "This conversation is resolved.");
  }
  if (input.author === "assistant" && !["AI_ACTIVE", "ESCALATION_PENDING"].includes(session.status)) {
    throw new ChatStateError("INVALID_CHAT_STATE", "AI cannot reply after a specialist takes over.");
  }
  if (input.author === "agent") {
    if (session.status !== "HUMAN_ACTIVE") {
      throw new ChatStateError("INVALID_CHAT_STATE", "Take over the conversation before replying.");
    }
    if (!input.authorStaffId || session.agentStaffId !== input.authorStaffId) {
      throw new ChatStateError("NOT_CHAT_OWNER", "Only the assigned staff member can reply.");
    }
  }
}

export async function appendMessage(input: AppendInput): Promise<{ message: ChatMessage; deduped: boolean }> {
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
    const locked = await client.query(`SELECT * FROM support_chat_sessions WHERE id = $1 FOR UPDATE`, [input.sessionId]);
    if (!locked.rows[0]) throw new ChatStateError("CHAT_NOT_FOUND", "Unknown conversation.");
    assertMessageAllowed(mapSession(locked.rows[0]), input);
    const message = await insertMessage(client, { ...input, text });
    await client.query("COMMIT");
    return { message, deduped: false };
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

export async function messageByClientToken(sessionId: number, clientToken: string): Promise<ChatMessage | null> {
  const { rows } = await pool.query(
    `SELECT * FROM support_chat_messages WHERE session_id = $1 AND client_token = $2`,
    [sessionId, clientToken],
  );
  return rows[0] ? mapMessage(rows[0]) : null;
}

export interface CustomerTurnResult {
  reply?: string;
  degraded?: boolean;
  handover?: boolean;
}

export interface CustomerTurn {
  id: number;
  sessionId: number;
  clientToken: string;
  message: ChatMessage;
  state: "PENDING" | "PROCESSING" | "COMPLETED";
  claimId: string | null;
  result: CustomerTurnResult | null;
}

function mapCustomerTurn(row: any, messageRow?: any): CustomerTurn {
  return {
    id: row.turn_id ?? row.id,
    sessionId: row.session_id,
    clientToken: row.client_token,
    message: mapMessage(messageRow ?? {
      id: row.message_id,
      session_id: row.session_id,
      seq: row.message_seq,
      author: "customer",
      author_staff_id: null,
      author_name: null,
      text: row.message_text,
      created_at: row.message_created_at,
    }),
    state: row.state,
    claimId: row.claim_id ?? null,
    result: row.result ?? null,
  };
}

/** Commits the customer message and its recoverable logical-turn record together. */
export async function appendCustomerTurn(input: {
  sessionId: number;
  text: string;
  clientToken: string;
}): Promise<{ turn: CustomerTurn; deduped: boolean }> {
  const text = input.text.trim();
  if (!text || !input.clientToken) throw new Error("customer turns require text and a client token");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(`SELECT * FROM support_chat_sessions WHERE id = $1 FOR UPDATE`, [input.sessionId]);
    if (!locked.rows[0]) throw new ChatStateError("CHAT_NOT_FOUND", "Unknown conversation.");
    const existing = await client.query(
      `SELECT t.id AS turn_id, t.*, m.seq AS message_seq, m.text AS message_text,
              m.created_at AS message_created_at
         FROM support_chat_customer_turns t
         JOIN support_chat_messages m ON m.id = t.message_id
        WHERE t.session_id = $1 AND t.client_token = $2`,
      [input.sessionId, input.clientToken],
    );
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return { turn: mapCustomerTurn(existing.rows[0]), deduped: true };
    }
    const priorMessage = await client.query(
      `SELECT m.*, a.text AS prior_reply, e.id AS escalation_id
         FROM support_chat_messages m
         LEFT JOIN LATERAL (
           SELECT reply.text FROM support_chat_messages reply
            WHERE reply.session_id=m.session_id AND reply.author='assistant' AND reply.seq>m.seq
              AND NOT EXISTS (
                SELECT 1 FROM support_chat_messages later
                 WHERE later.session_id=m.session_id AND later.author='customer'
                   AND later.seq>m.seq AND later.seq<reply.seq
              )
            ORDER BY reply.seq LIMIT 1
         ) a ON TRUE
         LEFT JOIN support_chat_escalations e ON e.session_id=m.session_id AND e.escalated_at>=m.created_at
        WHERE m.session_id=$1 AND m.client_token=$2 AND m.author='customer'`,
      [input.sessionId, input.clientToken],
    );
    if (priorMessage.rows[0]) {
      const prior = priorMessage.rows[0];
      const completed = prior.prior_reply != null || prior.escalation_id != null
        || ["HUMAN_ACTIVE", "RESOLVED"].includes(locked.rows[0].status);
      const adopted = await client.query(
        `INSERT INTO support_chat_customer_turns
           (session_id,client_token,message_id,state,result,completed_at)
         VALUES ($1,$2,$3,$4::varchar,$5::jsonb,CASE WHEN $4::varchar='COMPLETED' THEN now() ELSE NULL END)
         ON CONFLICT (session_id,client_token) DO UPDATE SET updated_at=now()
         RETURNING *`,
        [input.sessionId, input.clientToken, prior.id, completed ? "COMPLETED" : "PENDING",
          completed ? JSON.stringify({ ...(prior.prior_reply ? { reply: prior.prior_reply } : {}), handover: prior.escalation_id != null }) : null],
      );
      await client.query("COMMIT");
      return { turn: mapCustomerTurn(adopted.rows[0], prior), deduped: true };
    }
    assertMessageAllowed(mapSession(locked.rows[0]), {
      sessionId: input.sessionId,
      author: "customer",
      text,
      clientToken: input.clientToken,
    });
    const message = await insertMessage(client, {
      sessionId: input.sessionId,
      author: "customer",
      text,
      clientToken: input.clientToken,
    });
    const inserted = await client.query(
      `INSERT INTO support_chat_customer_turns (session_id, client_token, message_id)
       VALUES ($1,$2,$3) RETURNING *`,
      [input.sessionId, input.clientToken, message.id],
    );
    await client.query("COMMIT");
    return { turn: mapCustomerTurn(inserted.rows[0], {
      id: message.id, session_id: message.sessionId, seq: message.seq, author: message.author,
      author_staff_id: null, author_name: null, text: message.text, created_at: message.createdAt,
    }), deduped: false };
  } catch (error: any) {
    await client.query("ROLLBACK").catch(() => {});
    if (error?.code === "23505") {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const { rows } = await pool.query(
          `SELECT t.id AS turn_id, t.*, m.seq AS message_seq, m.text AS message_text,
                  m.created_at AS message_created_at
             FROM support_chat_customer_turns t
             JOIN support_chat_messages m ON m.id = t.message_id
            WHERE t.session_id = $1 AND t.client_token = $2`,
          [input.sessionId, input.clientToken],
        );
        if (rows[0]) return { turn: mapCustomerTurn(rows[0]), deduped: true };
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

export const CUSTOMER_TURN_LEASE_SECONDS = 300;

export async function claimCustomerTurn(turnId: number, claimId: string): Promise<CustomerTurn | null> {
  const { rows } = await pool.query(
    `UPDATE support_chat_customer_turns
        SET state = 'PROCESSING', claim_id = $2, claimed_at = now(), attempts = attempts + 1,
            last_error = NULL, updated_at = now()
      WHERE id = $1 AND state <> 'COMPLETED'
        AND (state = 'PENDING' OR claimed_at IS NULL OR claimed_at < now() - ($3 * interval '1 second'))
      RETURNING *`,
    [turnId, claimId, CUSTOMER_TURN_LEASE_SECONDS],
  );
  if (!rows[0]) return null;
  const message = await pool.query(`SELECT * FROM support_chat_messages WHERE id = $1`, [rows[0].message_id]);
  return mapCustomerTurn(rows[0], message.rows[0]);
}

export async function renewCustomerTurnClaim(turnId: number, claimId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE support_chat_customer_turns SET claimed_at=now(), updated_at=now()
      WHERE id=$1 AND claim_id=$2 AND state='PROCESSING' RETURNING id`,
    [turnId, claimId],
  );
  return Boolean(rows[0]);
}

export async function customerTurnById(turnId: number): Promise<CustomerTurn | null> {
  const { rows } = await pool.query(
    `SELECT t.id AS turn_id, t.*, m.seq AS message_seq, m.text AS message_text,
            m.created_at AS message_created_at
       FROM support_chat_customer_turns t JOIN support_chat_messages m ON m.id = t.message_id
      WHERE t.id = $1`,
    [turnId],
  );
  return rows[0] ? mapCustomerTurn(rows[0]) : null;
}

export async function completeCustomerTurn(
  turnId: number,
  claimId: string,
  result: CustomerTurnResult,
): Promise<void> {
  const changed = await pool.query(
    `UPDATE support_chat_customer_turns
        SET state = 'COMPLETED', result = $3::jsonb, completed_at = now(), updated_at = now()
      WHERE id = $1 AND claim_id = $2 AND state = 'PROCESSING'
      RETURNING id`,
    [turnId, claimId, JSON.stringify(result)],
  );
  if (!changed.rows[0]) throw new Error("customer turn claim was lost before completion");
}

export async function releaseCustomerTurn(turnId: number, claimId: string, error: unknown): Promise<void> {
  await pool.query(
    `UPDATE support_chat_customer_turns
        SET state = 'PENDING', claim_id = NULL, claimed_at = NULL, last_error = $3, updated_at = now()
      WHERE id = $1 AND claim_id = $2 AND state = 'PROCESSING'`,
    [turnId, claimId, String(error instanceof Error ? error.message : error).slice(0, 1000)],
  );
}

export type EscalationInput = ReturnType<typeof escalationSnapshot>;

export async function createEscalation(
  sessionId: number,
  assistantReply?: string,
  assistantClientToken?: string,
): Promise<{ session: ChatSession; escalation: ChatEscalation; created: boolean } | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(`SELECT * FROM support_chat_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    if (!locked.rows[0]) {
      await client.query("COMMIT");
      return null;
    }
    const current = mapSession(locked.rows[0]);
    const existing = await client.query(`SELECT * FROM support_chat_escalations WHERE session_id = $1`, [sessionId]);
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return { session: current, escalation: mapEscalation(existing.rows[0]), created: false };
    }
    if (current.status !== "AI_ACTIVE") {
      await client.query("COMMIT");
      return null;
    }
    // Build the immutable dossier from the row locked above. Route-local or model-provided
    // payloads cannot bypass taxonomy, readiness, priority, or minimisation policy.
    const input = escalationSnapshot(current.triageState);
    const changed = await client.query(
      `UPDATE support_chat_sessions
          SET status = 'ESCALATION_PENDING', waiting_since = COALESCE(waiting_since, now()), updated_at = now()
        WHERE id = $1 AND status = 'AI_ACTIVE' RETURNING *`,
      [sessionId],
    );
    if (!changed.rows[0]) {
      const concurrent = await client.query(`SELECT * FROM support_chat_escalations WHERE session_id = $1`, [sessionId]);
      await client.query("COMMIT");
      return concurrent.rows[0]
        ? { session: (await sessionById(sessionId))!, escalation: mapEscalation(concurrent.rows[0]), created: false }
        : null;
    }
    const inserted = await client.query(
      `INSERT INTO support_chat_escalations
         (session_id, category, reference_disposition, reference_details, reference_available, issue_description,
          troubleshooting_context, summary, missing_information, reason, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (session_id) DO NOTHING RETURNING *`,
      [sessionId, input.category, input.referenceDisposition,
        input.referenceDetails ? JSON.stringify(input.referenceDetails) : null,
        input.referenceAvailable ?? false, input.issueDescription.trim(), input.troubleshootingContext ?? null,
        input.summary ?? null, input.missingInformation ?? null, input.reason.trim(), input.priority ?? "NORMAL"],
    );
    if (!inserted.rows[0]) {
      const concurrent = await client.query(`SELECT * FROM support_chat_escalations WHERE session_id = $1`, [sessionId]);
      await client.query("COMMIT");
      return concurrent.rows[0]
        ? { session: (await sessionById(sessionId))!, escalation: mapEscalation(concurrent.rows[0]), created: false }
        : null;
    }
    if (assistantReply?.trim()) {
      await insertMessage(client, {
        sessionId,
        author: "assistant",
        text: assistantReply,
        authorName: "PulsePay Support",
        clientToken: assistantClientToken ?? null,
      });
    }
    await insertMessage(client, {
      sessionId,
      author: "system",
      text: "You're in the queue. Someone from our support team will reply here shortly.",
    });
    await insertNotificationIntent(client, {
      dedupeKey: `support-chat-escalated:${sessionId}`,
      userId: current.userId,
      title: "Professional support requested",
      body: "Your chat is in the support queue. We’ll let you know when a team member joins.",
      status: "ESCALATION_PENDING",
      sessionId,
    });
    await notify(client, sessionId, { status: true, queue: true });
    await client.query("COMMIT");
    return { session: mapSession(changed.rows[0]), escalation: mapEscalation(inserted.rows[0]), created: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function refreshPendingEscalation(sessionId: number): Promise<ChatEscalation | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(`SELECT * FROM support_chat_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    if (!locked.rows[0] || locked.rows[0].status !== "ESCALATION_PENDING") {
      await client.query("COMMIT");
      return null;
    }
    const input = escalationSnapshot(mapSession(locked.rows[0]).triageState);
    const updated = await client.query(
      `UPDATE support_chat_escalations
          SET category = $2, reference_disposition = $3, reference_details = $4, reference_available = $5,
              issue_description = $6, troubleshooting_context = $7, summary = $8,
              missing_information = $9, reason = $10, priority = $11, updated_at = now()
        WHERE session_id = $1 AND assigned_staff_id IS NULL RETURNING *`,
      [sessionId, input.category, input.referenceDisposition,
        input.referenceDetails ? JSON.stringify(input.referenceDetails) : null,
        input.referenceAvailable, input.issueDescription, input.troubleshootingContext, input.summary,
        input.missingInformation, input.reason, input.priority],
    );
    await client.query("COMMIT");
    return updated.rows[0] ? mapEscalation(updated.rows[0]) : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export interface TakeoverResult {
  session: ChatSession;
  escalation: ChatEscalation;
  joinedMessage: ChatMessage | null;
  deduped: boolean;
}

export async function takeOverSession(
  sessionId: number,
  staffId: string,
  staffName: string,
): Promise<TakeoverResult | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const changed = await client.query(
      `UPDATE support_chat_sessions
          SET status = 'HUMAN_ACTIVE', agent_staff_id = $2, agent_name = $3,
              claimed_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'ESCALATION_PENDING' RETURNING *`,
      [sessionId, staffId, staffName],
    );
    if (!changed.rows[0]) {
      const currentRows = await client.query(`SELECT * FROM support_chat_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
      const escalationRows = await client.query(`SELECT * FROM support_chat_escalations WHERE session_id = $1`, [sessionId]);
      const current = currentRows.rows[0] ? mapSession(currentRows.rows[0]) : null;
      if (current?.status === "HUMAN_ACTIVE" && current.agentStaffId === staffId && escalationRows.rows[0]) {
        await client.query("COMMIT");
        return { session: current, escalation: mapEscalation(escalationRows.rows[0]), joinedMessage: null, deduped: true };
      }
      await client.query("COMMIT");
      return null;
    }
    const escalation = await client.query(
      `UPDATE support_chat_escalations
          SET assigned_staff_id = $2, assigned_staff_name = $3, assigned_at = now(), updated_at = now()
        WHERE session_id = $1 RETURNING *`,
      [sessionId, staffId, staffName],
    );
    if (!escalation.rows[0]) throw new Error("Escalation dossier is missing for a pending session.");
    const joinedMessage = await insertMessage(client, {
      sessionId,
      author: "system",
      text: `${staffName} has joined the chat`,
    });
    const session = mapSession(changed.rows[0]);
    await insertNotificationIntent(client, {
      dedupeKey: `support-chat-takeover:${sessionId}:${session.claimedAt ?? "claimed"}`,
      userId: session.userId,
      title: "A support specialist joined",
      body: `${session.agentName ?? "A support specialist"} has joined your chat.`,
      status: "HUMAN_ACTIVE",
      agentName: session.agentName,
      sessionId,
    });
    await notify(client, sessionId, { status: true, queue: true });
    await client.query("COMMIT");
    // The agent's photo, best-effort and after the takeover is committed, so a missing photo or
    // staff table can never block a customer from reaching a human.
    try {
      const photo = await pool.query(
        `UPDATE support_chat_sessions
            SET agent_photo_url = (SELECT photo_url FROM staff_accounts WHERE id = $2)
          WHERE id = $1 RETURNING agent_photo_url`,
        [sessionId, staffId],
      );
      session.agentPhotoUrl = photo.rows[0]?.agent_photo_url ?? null;
    } catch {
      session.agentPhotoUrl = null;
    }
    return { session, escalation: mapEscalation(escalation.rows[0]), joinedMessage, deduped: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function releaseSession(sessionId: number, staffId: string): Promise<ChatSession> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const changed = await client.query(
      `UPDATE support_chat_sessions
          SET status = 'ESCALATION_PENDING', agent_staff_id = NULL, agent_name = NULL,
              claimed_at = NULL, waiting_since = COALESCE(waiting_since, now()), updated_at = now()
        WHERE id = $1 AND status = 'HUMAN_ACTIVE' AND agent_staff_id = $2 RETURNING *`,
      [sessionId, staffId],
    );
    if (!changed.rows[0]) {
      await client.query("ROLLBACK");
      return await throwOwnerOrState(sessionId, staffId);
    }
    await client.query(
      `UPDATE support_chat_escalations
          SET assigned_staff_id = NULL, assigned_staff_name = NULL, assigned_at = NULL, updated_at = now()
        WHERE session_id = $1`,
      [sessionId],
    );
    await insertMessage(client, {
      sessionId,
      author: "system",
      text: "Another member of our support team will pick this up shortly.",
    });
    await notify(client, sessionId, { status: true, queue: true });
    await client.query("COMMIT");
    return mapSession(changed.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function throwOwnerOrState(sessionId: number, staffId: string): Promise<never> {
  const session = await sessionById(sessionId);
  if (!session) throw new ChatStateError("CHAT_NOT_FOUND", "Unknown conversation.");
  if (session.status === "HUMAN_ACTIVE" && session.agentStaffId !== staffId) {
    throw new ChatStateError("NOT_CHAT_OWNER", "Only the assigned staff member can do that.");
  }
  if (session.status === "RESOLVED") throw new ChatStateError("CHAT_RESOLVED", "This conversation is resolved.");
  throw new ChatStateError("INVALID_CHAT_STATE", "That action is not valid in the current state.");
}

export async function resolveSession(
  sessionId: number,
  staffId: string,
  staffName: string,
  resolution: { code?: string | null; notes?: string | null } = {},
): Promise<ChatSession> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const changed = await client.query(
      `UPDATE support_chat_sessions
          SET status = 'RESOLVED', closed_at = now(), closed_by = $2, updated_at = now()
        WHERE id = $1 AND status = 'HUMAN_ACTIVE' AND agent_staff_id = $2 RETURNING *`,
      [sessionId, staffId],
    );
    if (!changed.rows[0]) {
      await client.query("ROLLBACK");
      const existing = await sessionById(sessionId);
      if (existing?.status === "RESOLVED") {
        const { rows } = await pool.query(`SELECT closed_by FROM support_chat_sessions WHERE id = $1`, [sessionId]);
        if (rows[0]?.closed_by === staffId) return Object.assign(existing, { deduped: true });
      }
      return await throwOwnerOrState(sessionId, staffId);
    }
    await client.query(
      `UPDATE support_chat_escalations
          SET resolved_at = now(), resolved_by_staff_id = $2, resolved_by_staff_name = $3,
              resolution_code = $4, resolution_notes = $5, updated_at = now()
        WHERE session_id = $1`,
      [sessionId, staffId, staffName, resolution.code ?? null, resolution.notes ?? null],
    );
    await insertMessage(client, {
      sessionId,
      author: "system",
      text: "This chat has been resolved by our team. If you need anything else, start a new chat.",
    });
    await notify(client, sessionId, { status: true, queue: true });
    await client.query("COMMIT");
    return mapSession(changed.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function touchAgentPresence(staffId: string, staffName: string): Promise<void> {
  await pool.query(
    `INSERT INTO support_agent_presence (staff_id, staff_name, last_seen_at)
     VALUES ($1, $2, now())
     ON CONFLICT (staff_id) DO UPDATE SET last_seen_at = now(), staff_name = EXCLUDED.staff_name`,
    [staffId, staffName],
  );
}

export type QueueScope = { all: true } | { all: false; departments: string[]; includeDefault: boolean };

/** SQL and params for "chats in the queues this agent works". */
function scopeSql(scope: QueueScope | undefined, column: string, firstParam: number): { sql: string; params: unknown[] } {
  if (!scope || scope.all) return { sql: "TRUE", params: [] };
  const parts: string[] = [];
  const params: unknown[] = [];
  if (scope.departments.length) {
    params.push(scope.departments);
    parts.push(`${column} = ANY($${firstParam}::text[])`);
  }
  if (scope.includeDefault) parts.push(`${column} IS NULL`);
  return { sql: parts.length ? `(${parts.join(" OR ")})` : "FALSE", params };
}

export interface QueueSession {
  id: number;
  status: SessionStatus;
  department: string | null;
  category: string;
  priority: EscalationPriority;
  summary: string | null;
  waitingSince: string | null;
  claimedAt: string | null;
  agentStaffId: string | null;
  agentName: string | null;
  updatedAt: string;
  escalatedAt: string;
  unreadFromCustomer: number;
}

export async function agentQueue(limit = 100, scope?: QueueScope): Promise<QueueSession[]> {
  const where = scopeSql(scope, "s.department", 2);
  const { rows } = await pool.query(
    `SELECT s.id, s.status, s.waiting_since, s.claimed_at, s.department,
            s.agent_staff_id, s.agent_name, s.updated_at,
            e.category, e.priority, e.summary, e.escalated_at,
            (SELECT count(*) FROM support_chat_messages m
              WHERE m.session_id = s.id AND m.author = 'customer'
                AND (s.claimed_at IS NULL OR m.created_at > s.claimed_at))::int AS unread_from_customer
       FROM support_chat_sessions s
       JOIN support_chat_escalations e ON e.session_id = s.id
      WHERE s.status IN ('ESCALATION_PENDING', 'HUMAN_ACTIVE') AND ${where.sql}
      ORDER BY CASE s.status WHEN 'ESCALATION_PENDING' THEN 0 ELSE 1 END,
               CASE e.priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 ELSE 3 END,
               e.escalated_at ASC
      LIMIT $1`,
    [limit, ...where.params],
  );
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    department: r.department ?? null,
    category: r.category,
    priority: r.priority,
    summary: r.summary ?? null,
    waitingSince: r.waiting_since ?? null,
    claimedAt: r.claimed_at ?? null,
    agentStaffId: r.agent_staff_id ?? null,
    agentName: r.agent_name ?? null,
    updatedAt: r.updated_at,
    escalatedAt: r.escalated_at,
    unreadFromCustomer: r.unread_from_customer ?? 0,
  }));
}

export async function queueCounts(scope?: QueueScope): Promise<Record<string, number>> {
  const where = scopeSql(scope, "department", 1);
  const { rows } = await pool.query<{ status: string; n: string }>(
    `SELECT status, count(*)::text AS n FROM support_chat_sessions WHERE ${where.sql} GROUP BY status`,
    where.params,
  );
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}

/**
 * Pass a live chat on. With `to`, that person joins straight away; without, the chat waits in the
 * department's queue. Only the agent in the chat can pass it, unless `override` (a super admin).
 */
export async function transferSession(
  sessionId: number,
  fromStaffId: string,
  move: { department: string | null; departmentLabel: string; to: { id: string; name: string } | null; override?: boolean },
): Promise<ChatSession> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query(`SELECT * FROM support_chat_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    const row = current.rows[0];
    if (!row) throw new ChatStateError("CHAT_NOT_FOUND", "Unknown conversation.");
    if (row.status === "RESOLVED") throw new ChatStateError("CHAT_RESOLVED", "This conversation is resolved.");
    const held = row.status === "HUMAN_ACTIVE";
    if (!move.override && !(held && row.agent_staff_id === fromStaffId)) {
      throw new ChatStateError("NOT_CHAT_OWNER", "Only the person in this chat can pass it on.");
    }
    const changed = move.to
      ? await client.query(
          `UPDATE support_chat_sessions
              SET status = 'HUMAN_ACTIVE', department = $2, agent_staff_id = $3, agent_name = $4,
                  agent_photo_url = NULL, claimed_at = now(), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [sessionId, move.department, move.to.id, move.to.name],
        )
      : await client.query(
          `UPDATE support_chat_sessions
              SET status = 'ESCALATION_PENDING', department = $2, agent_staff_id = NULL, agent_name = NULL,
                  agent_photo_url = NULL, claimed_at = NULL, waiting_since = now(), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [sessionId, move.department],
        );
    await client.query(
      `UPDATE support_chat_escalations
          SET assigned_staff_id = $2::text, assigned_staff_name = $3::text,
              assigned_at = CASE WHEN $4::boolean THEN now() ELSE NULL END, updated_at = now()
        WHERE session_id = $1`,
      [sessionId, move.to?.id ?? null, move.to?.name ?? null, !!move.to],
    );
    await insertMessage(client, {
      sessionId,
      author: "system",
      text: move.to
        ? `${move.to.name} has joined the chat`
        : `We've passed your chat to our ${move.departmentLabel} team. Someone will join you shortly.`,
    });
    await notify(client, sessionId, { status: true, queue: true });
    await client.query("COMMIT");
    const session = mapSession(changed.rows[0]);
    // The new agent's photo, best-effort and after the move is committed, as on takeover.
    if (move.to) {
      try {
        const photo = await pool.query(
          `UPDATE support_chat_sessions
              SET agent_photo_url = (SELECT photo_url FROM staff_accounts WHERE id = $2)
            WHERE id = $1 RETURNING agent_photo_url`,
          [sessionId, move.to.id],
        );
        session.agentPhotoUrl = photo.rows[0]?.agent_photo_url ?? null;
      } catch {
        session.agentPhotoUrl = null;
      }
    }
    return session;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
