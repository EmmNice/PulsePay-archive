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
  agentName: string | null;
  waitingSince: string | null;
  claimedAt: string | null;
  closedAt: string | null;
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
    agentName: r.agent_name ?? null,
    waitingSince: r.waiting_since ?? null,
    claimedAt: r.claimed_at ?? null,
    closedAt: r.closed_at ?? null,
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

export type EscalationInput = ReturnType<typeof escalationSnapshot>;

export async function createEscalation(
  sessionId: number,
  assistantReply?: string,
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
      });
    }
    await insertMessage(client, {
      sessionId,
      author: "system",
      text: "You're in the professional support queue. A team member will join after taking over this chat.",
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

export async function takeOverSession(
  sessionId: number,
  staffId: string,
  staffName: string,
): Promise<{ session: ChatSession; escalation: ChatEscalation; joinedMessage: ChatMessage } | null> {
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
    await notify(client, sessionId, { status: true, queue: true });
    await client.query("COMMIT");
    return { session: mapSession(changed.rows[0]), escalation: mapEscalation(escalation.rows[0]), joinedMessage };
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
      text: "This chat has returned to the professional support queue for another team member.",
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

export type QueueSession = ChatSession & { unreadFromCustomer: number; escalation: ChatEscalation };

export async function agentQueue(limit = 100): Promise<QueueSession[]> {
  const { rows } = await pool.query(
    `SELECT s.*,
            (SELECT count(*) FROM support_chat_messages m
              WHERE m.session_id = s.id AND m.author = 'customer'
                AND (s.claimed_at IS NULL OR m.created_at > s.claimed_at))::int AS unread_from_customer,
            e.id AS escalation_id, e.session_id AS escalation_session_id,
            e.category AS escalation_category, e.reference_disposition AS escalation_reference_disposition,
            e.reference_details AS escalation_reference_details,
            e.reference_available AS escalation_reference_available,
            e.issue_description AS escalation_issue_description,
            e.troubleshooting_context AS escalation_troubleshooting_context,
            e.summary AS escalation_summary, e.missing_information AS escalation_missing_information,
            e.reason AS escalation_reason, e.priority AS escalation_priority,
            e.created_at AS escalation_created_at, e.escalated_at AS escalation_escalated_at,
            e.assigned_staff_id AS escalation_assigned_staff_id,
            e.assigned_staff_name AS escalation_assigned_staff_name,
            e.assigned_at AS escalation_assigned_at, e.resolved_at AS escalation_resolved_at,
            e.resolved_by_staff_id AS escalation_resolved_by_staff_id,
            e.resolved_by_staff_name AS escalation_resolved_by_staff_name,
            e.resolution_code AS escalation_resolution_code,
            e.resolution_notes AS escalation_resolution_notes, e.updated_at AS escalation_updated_at
       FROM support_chat_sessions s
       JOIN support_chat_escalations e ON e.session_id = s.id
      WHERE s.status IN ('ESCALATION_PENDING', 'HUMAN_ACTIVE')
      ORDER BY CASE s.status WHEN 'ESCALATION_PENDING' THEN 0 ELSE 1 END,
               CASE e.priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 ELSE 3 END,
               e.escalated_at ASC
      LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    ...mapSession(r),
    unreadFromCustomer: r.unread_from_customer ?? 0,
    escalation: mapEscalation(r),
  }));
}

export async function queueCounts(): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ status: string; n: string }>(
    `SELECT status, count(*)::text AS n FROM support_chat_sessions GROUP BY status`,
  );
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
