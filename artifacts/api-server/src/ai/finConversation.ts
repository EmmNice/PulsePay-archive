import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";

import { db } from "../db.js";

export interface FinTurn {
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  degraded?: boolean;
}

export interface FinConversation {
  id: number;
  title: string | null;
  turns: FinTurn[];
}

/**
 * How many turns of the CURRENT conversation the model sees.
 *
 * Was 12, which is about five exchanges — short enough that a customer who explained their situation
 * near the top of a conversation found Fin had forgotten it by the bottom, and had to repeat
 * themselves. 40 covers a long sitting without the prompt growing without bound.
 *
 * The turn count is not the only limit: `historyForModel` also applies a character budget, because 40
 * turns of short acknowledgements and 40 turns of long explanations are very different amounts of
 * prompt, and only one of them fits comfortably.
 */
export const MODEL_HISTORY_TURNS = 40;

/**
 * Characters of history carried at most, oldest dropped first.
 *
 * A budget rather than a turn count, because that is what actually costs money and latency. Roughly
 * 6,000 tokens, which leaves ample room alongside the financial context in every model this runs on.
 */
export const MODEL_HISTORY_CHARS = 24_000;

const MAX_TURNS_PER_CONVERSATION = 400;

let schemaReady: Promise<void> | null = null;

export async function ensureFinSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_conversations (
          id            SERIAL PRIMARY KEY,
          user_id       VARCHAR NOT NULL,
          title         TEXT,
          -- Set when the customer starts a new conversation. The old one is kept
          -- rather than deleted: "I have moved on from this thread" is not the same
          -- instruction as "destroy this".
          closed_at     TIMESTAMPTZ,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        ALTER TABLE fin_conversations DROP COLUMN IF EXISTS ticket_reference
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS fin_conversations_one_active_per_user
          ON fin_conversations (user_id) WHERE closed_at IS NULL
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS fin_messages (
          id              SERIAL PRIMARY KEY,
          conversation_id INTEGER NOT NULL REFERENCES fin_conversations(id) ON DELETE CASCADE,
          role            VARCHAR NOT NULL,
          body            TEXT NOT NULL,
          degraded        BOOLEAN NOT NULL DEFAULT false,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS fin_messages_conversation_idx
          ON fin_messages (conversation_id, created_at)
      `);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export async function getOrCreateActiveConversation(userId: string): Promise<number> {
  await ensureFinSchema();

  const existing = await db.execute<{ id: number }>(sql`
    SELECT id FROM fin_conversations WHERE user_id = ${userId} AND closed_at IS NULL LIMIT 1
  `);
  const found = (existing.rows as any[])[0];
  if (found?.id) return Number(found.id);

  const inserted = await db.execute<{ id: number }>(sql`
    INSERT INTO fin_conversations (user_id) VALUES (${userId})
    ON CONFLICT DO NOTHING
    RETURNING id
  `);
  const row = (inserted.rows as any[])[0];
  if (row?.id) return Number(row.id);

  const again = await db.execute<{ id: number }>(sql`
    SELECT id FROM fin_conversations WHERE user_id = ${userId} AND closed_at IS NULL LIMIT 1
  `);
  const second = (again.rows as any[])[0];
  if (second?.id) return Number(second.id);
  throw new Error("Could not open a Fin conversation");
}

export async function loadActiveConversation(userId: string): Promise<FinConversation | null> {
  await ensureFinSchema();

  const conv = await db.execute<{ id: number; title: string | null }>(sql`
    SELECT id, title FROM fin_conversations
      WHERE user_id = ${userId} AND closed_at IS NULL LIMIT 1
  `);
  const c = (conv.rows as any[])[0];
  if (!c?.id) return null;

  const msgs = await db.execute<{ role: string; body: string; degraded: boolean; created_at: Date }>(sql`
    SELECT role, body, degraded, created_at FROM fin_messages
      WHERE conversation_id = ${Number(c.id)}
      ORDER BY created_at ASC, id ASC
      LIMIT ${MAX_TURNS_PER_CONVERSATION}
  `);

  return {
    id: Number(c.id),
    title: c.title ?? null,
    turns: (msgs.rows as any[]).map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      text: String(m.body),
      createdAt: new Date(m.created_at).toISOString(),
      ...(m.degraded ? { degraded: true } : {}),
    })),
  };
}

export async function appendTurn(
  userId: string,
  conversationId: number,
  turn: { role: "user" | "assistant"; text: string; degraded?: boolean },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO fin_messages (conversation_id, role, body, degraded)
    SELECT ${conversationId}, ${turn.role}, ${turn.text}, ${turn.degraded ?? false}
      WHERE EXISTS (
        SELECT 1 FROM fin_conversations
          WHERE id = ${conversationId} AND user_id = ${userId}
      )
  `);
  await db.execute(sql`
    UPDATE fin_conversations SET updated_at = now()
      WHERE id = ${conversationId} AND user_id = ${userId}
  `);
}

/**
 * Establish the incoming user turn's actual predecessor under a short conversation-row lock.
 * The lock is released before any account reads or model call, so concurrent requests cannot both
 * treat the same stale affordability exchange as their immediate predecessor.
 */
export async function appendUserTurnWithHistory(
  userId: string,
  conversationId: number,
  text: string,
): Promise<{ role: "user" | "assistant"; text: string }[]> {
  await ensureFinSchema();
  return db.transaction(async (tx) => {
    const owned = await tx.execute(sql`
      SELECT id FROM fin_conversations
       WHERE id = ${conversationId} AND user_id = ${userId} AND closed_at IS NULL
       FOR UPDATE
    `);
    if (!(owned.rows as any[])[0]) throw new Error("Could not lock the active Fin conversation");

    const messages = await tx.execute(sql`
      SELECT role, body, degraded, created_at FROM fin_messages
       WHERE conversation_id = ${conversationId}
       ORDER BY created_at ASC, id ASC
       LIMIT ${MAX_TURNS_PER_CONVERSATION}
    `);
    const prior = historyForModel((messages.rows as any[]).map((message) => ({
      role: message.role === "assistant" ? "assistant" as const : "user" as const,
      text: String(message.body),
      createdAt: new Date(message.created_at).toISOString(),
      ...(message.degraded ? { degraded: true } : {}),
    })));

    await tx.execute(sql`
      INSERT INTO fin_messages (conversation_id, role, body, degraded)
      VALUES (${conversationId}, 'user', ${text}, false)
    `);
    await tx.execute(sql`
      UPDATE fin_conversations SET updated_at = now()
       WHERE id = ${conversationId} AND user_id = ${userId}
    `);
    return prior;
  });
}

/**
 * Write the real outcome of a confirmed action into the conversation.
 *
 * ## Why this exists
 *
 * The model is forbidden from claiming an action happened, because when it is composing a reply
 * nothing has happened yet. That rule was complete but one-sided: nothing ever told Fin when an
 * action DID happen, so on the next turn it knew only that a button had been offered. A customer who
 * tapped it and then asked "so is my budget set?" was talking to an assistant with no knowledge of
 * the thing it had just helped them do.
 *
 * The outcome is therefore persisted as an assistant turn, carrying the words the backend produced.
 * That makes it true in the only place that matters: it is in the history the model reads, so Fin
 * cannot contradict it, and it is in the transcript the customer can scroll back through.
 *
 * ## Why failures are written too
 *
 * A failure that is not recorded is a failure the model will later assume did not happen, and the
 * next best guess is that it succeeded. Recording it is what makes "that didn't go through" a
 * statement Fin can still make a minute later.
 *
 * Never throws. A conversation note is bookkeeping, and losing it must not turn a successful action
 * into an error response for the customer — the action really did happen, and reporting it as failed
 * would be the worse lie.
 */
export async function noteActionOutcome(
  userId: string,
  conversationId: number | null,
  text: string,
): Promise<void> {
  if (!conversationId || !text.trim()) return;
  try {
    await appendTurn(userId, conversationId, { role: "assistant", text: text.slice(0, 1000) });
  } catch (err: any) {
    console.error("[Fin] could not record an action outcome:", err?.message ?? err);
  }
}

const NOT_A_TOPIC =
  /^(?:h(?:i|ey|ello)|hiya|yo|good\s(?:morning|afternoon|evening|day)|greetings|(?:many\s)?thanks|thank\syou|thanks\sso\smuch|ok(?:ay)?|k|sure|cool|great|nice|alright|got\sit|noted|understood|fine|yes|yeah|yep|no|nope|nothing|never\smind|bye|goodbye|cheers|well\sdone|how\sare\syou|what'?s\sup|sup|test(?:ing)?)$/i;

export function isTitleWorthy(message: string): boolean {
  const core = message
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/[\s.,!?;:—–-]+$/u, "")
    .trim()
    .replace(/\s+/g, " ");
  if (core.length < 3) return false;
  return !NOT_A_TOPIC.test(core);
}

export async function titleIfUnset(
  userId: string,
  conversationId: number,
  firstMessage: string,
): Promise<void> {
  if (!isTitleWorthy(firstMessage)) return;
  const trimmed = firstMessage.trim().replace(/\s+/g, " ");
  const title = trimmed.length > 60 ? `${trimmed.slice(0, 60)}…` : trimmed;
  await db.execute(sql`
    UPDATE fin_conversations SET title = ${title}
      WHERE id = ${conversationId} AND user_id = ${userId} AND title IS NULL
  `);
}

export async function startNewConversation(userId: string): Promise<void> {
  await ensureFinSchema();
  await db.execute(sql`
    UPDATE fin_conversations SET closed_at = now(), updated_at = now()
      WHERE user_id = ${userId} AND closed_at IS NULL
  `);
}

export function historyForModel(turns: FinTurn[]): { role: "user" | "assistant"; text: string }[] {
  /*
   * Newest-first accumulation, then reversed — so when the budget runs out it is the OLDEST turns
   * that are dropped, never the most recent. Truncating from the wrong end would leave Fin holding
   * the opening of a conversation and missing what the customer just said.
   */
  const candidates = turns.slice(-MODEL_HISTORY_TURNS);
  const kept: { role: "user" | "assistant"; text: string }[] = [];
  let budget = MODEL_HISTORY_CHARS;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const turn = candidates[i]!;
    const cost = turn.text.length;
    // Always keep at least the latest turn, whatever its size: a conversation with no last message
    // is worse than one that is slightly over budget.
    if (kept.length > 0 && cost > budget) break;
    budget -= cost;
    kept.push({ role: turn.role, text: turn.text });
  }

  return kept.reverse();
}

export interface PriorConversation {
  title: string;
  when: string;
  /** The last thing the customer asked in that thread. */
  lastAsked: string;
  /** What Fin last told them in it. */
  lastAnswered: string;
}

/**
 * What the customer discussed in their EARLIER conversations.
 *
 * ## Why this exists
 *
 * Opening a new chat wiped Fin's memory completely: history is per-conversation, so a customer who
 * had worked something out on Monday found Fin knew nothing about it on Tuesday and made them explain
 * it again. "He should remember what they discussed and how they settled it" is the requirement, and
 * a per-thread window cannot meet it however wide it is.
 *
 * ## Why a digest and not the whole transcript
 *
 * Carrying every past message would blow the prompt budget and bury the current question. What
 * actually carries over is the SUBJECT and the OUTCOME, so each earlier thread contributes its title
 * plus the last exchange in it — the question that was being resolved and the answer it reached. That
 * is enough for Fin to say "we went through this on Monday" and pick the thread back up, and it is
 * capped hard so a heavy user's history cannot crowd out their present one.
 *
 * Excludes the active conversation, whose turns are already supplied in full.
 */
export async function priorConversations(
  userId: string,
  excludeConversationId: number | null,
  limit = 4,
): Promise<PriorConversation[]> {
  await ensureFinSchema();

  const rows = await db.execute<any>(sql`
    SELECT
      c.id,
      c.title,
      c.updated_at,
      (SELECT m.body FROM fin_messages m
         WHERE m.conversation_id = c.id AND m.role = 'user'
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_user,
      (SELECT m.body FROM fin_messages m
         WHERE m.conversation_id = c.id AND m.role = 'assistant'
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_assistant
    FROM fin_conversations c
    WHERE c.user_id = ${userId}
      AND (${excludeConversationId}::int IS NULL OR c.id <> ${excludeConversationId}::int)
      AND EXISTS (SELECT 1 FROM fin_messages m WHERE m.conversation_id = c.id)
    ORDER BY c.updated_at DESC
    LIMIT ${limit}
  `);

  const cap = (value: unknown, max: number): string => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  };

  return (rows.rows as any[])
    .map((r) => ({
      title: cap(r.title, 80) || "Untitled",
      when: r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 10) : "unknown date",
      lastAsked: cap(r.last_user, 200),
      lastAnswered: cap(r.last_assistant, 320),
    }))
    .filter((c) => c.lastAsked !== "" || c.lastAnswered !== "");
}

const PREVIEW_LENGTH = 110;

export function previewOf(body: string): string {
  return body
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|\s)\*(?!\s)(.+?)\*(?=$|[\s.,;:!?])/g, "$1$2")
    .replace(/(^|\n)\s*[-*]\s+/g, "$1· ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PREVIEW_LENGTH);
}

export interface FinConversationSummary {
  id: number;
  title: string | null;
  preview: string | null;
  updatedAt: string;
  createdAt: string;
  messageCount: number;
  active: boolean;
}

export async function listConversations(
  userId: string,
  limit = 50,
): Promise<FinConversationSummary[]> {
  await ensureFinSchema();

  const rows = await db.execute<any>(sql`
    SELECT
      c.id,
      c.title,
      c.created_at,
      c.updated_at,
      c.closed_at,
      (SELECT COUNT(*) FROM fin_messages m WHERE m.conversation_id = c.id) AS message_count,
      (SELECT m.body FROM fin_messages m
         WHERE m.conversation_id = c.id
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_body
    FROM fin_conversations c
    WHERE c.user_id = ${userId}
    ORDER BY c.updated_at DESC
    LIMIT ${limit}
  `);

  return (rows.rows as any[])
    .filter((r) => Number(r.message_count) > 0)
    .map((r) => {
      const body = r.last_body ? String(r.last_body) : null;
      const firstLine = body ? previewOf(body) : null;
      return {
        id: Number(r.id),
        title: r.title ?? null,
        preview: firstLine,
        updatedAt: new Date(r.updated_at).toISOString(),
        createdAt: new Date(r.created_at).toISOString(),
        messageCount: Number(r.message_count),
        active: r.closed_at === null,
          };
    });
}

export async function loadConversationById(
  userId: string,
  conversationId: number,
): Promise<FinConversation | null> {
  await ensureFinSchema();

  const conv = await db.execute<any>(sql`
    SELECT id, title FROM fin_conversations
      WHERE id = ${conversationId} AND user_id = ${userId} LIMIT 1
  `);
  const c = (conv.rows as any[])[0];
  if (!c?.id) return null;

  const msgs = await db.execute<any>(sql`
    SELECT role, body, degraded, created_at FROM fin_messages
      WHERE conversation_id = ${Number(c.id)}
      ORDER BY created_at ASC, id ASC
      LIMIT ${MAX_TURNS_PER_CONVERSATION}
  `);

  return {
    id: Number(c.id),
    title: c.title ?? null,
    turns: (msgs.rows as any[]).map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      text: String(m.body),
      createdAt: new Date(m.created_at).toISOString(),
      ...(m.degraded ? { degraded: true } : {}),
    })),
  };
}

export async function reopenConversation(userId: string, conversationId: number): Promise<boolean> {
  await ensureFinSchema();

  const owned = await db.execute<any>(sql`
    SELECT id FROM fin_conversations WHERE id = ${conversationId} AND user_id = ${userId} LIMIT 1
  `);
  if (!(owned.rows as any[])[0]?.id) return false;

  await db.execute(sql`
    UPDATE fin_conversations SET closed_at = now()
      WHERE user_id = ${userId} AND closed_at IS NULL AND id <> ${conversationId}
  `);
  await db.execute(sql`
    UPDATE fin_conversations SET closed_at = NULL, updated_at = now()
      WHERE id = ${conversationId} AND user_id = ${userId}
  `);
  return true;
}
