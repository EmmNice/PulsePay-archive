/**
 * Fin conversations, stored server-side.
 *
 * ## Why
 *
 * The thread lived in React state and nowhere else. Navigating away, refreshing, or
 * opening the app on another device wiped it — and the client never sent the turns
 * back to the server either, so Fin answered every question with no memory of the
 * one before it. "And last month?" had nothing to refer to.
 *
 * ## Scope
 *
 * Deliberately separate from support tickets, and no longer connected to them at all.
 *
 * A Fin thread used to be linked to a support case when the assistant judged a matter
 * needed a person. That was removed on the product owner's instruction: Fin is a tool
 * for understanding your own money, and a question should get an answer rather than a
 * case number. Support has its own front door and the customer decides when to use it,
 * so nothing here files, routes or references a ticket.
 *
 * ## What is stored
 *
 * The customer's words and Fin's replies. Not the financial context block — that is
 * rebuilt from the ledger on every turn, so storing it would duplicate account data
 * into a second place with a different retention story, and it would go stale.
 */
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";

import { db } from "../db.js";

/** One turn, as the client and the model both see it. */
export interface FinTurn {
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  /** True when the reply came from the degraded path (model unreachable). */
  degraded?: boolean;
}

export interface FinConversation {
  id: number;
  title: string | null;
  turns: FinTurn[];
}

/**
 * How many turns are replayed to the model.
 *
 * Six exchanges is enough for "and last month?" to resolve while keeping the prompt
 * bounded — the financial context block is already substantial, and an unbounded
 * history would push it out of the window on a long thread.
 */
export const MODEL_HISTORY_TURNS = 12;

/** Cap per conversation, so one thread cannot grow without limit. */
const MAX_TURNS_PER_CONVERSATION = 400;

let schemaReady: Promise<void> | null = null;

/**
 * Create the tables on first use.
 *
 * Deploys do not run `drizzle-kit push`, so anything needed at runtime has to be
 * ensured here — the same approach the other runtime migrations take.
 */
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
      /*
       * Escalation was removed on the product owner's instruction, so the column that
       * linked a thread to a support ticket goes with it. The tickets themselves are
       * untouched — they live in their own table and are reachable from Support. All
       * that is dropped is the link, which nothing reads any more.
       */
      await db.execute(sql`
        ALTER TABLE fin_conversations DROP COLUMN IF EXISTS ticket_reference
      `);
      // One ACTIVE conversation per customer, enforced by the database rather than
      // by application checks — two tabs opening Fin at once would otherwise both
      // create one and the thread would silently fork.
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

/** The customer's open conversation, creating one if there is none. */
export async function getOrCreateActiveConversation(userId: string): Promise<number> {
  await ensureFinSchema();

  const existing = await db.execute<{ id: number }>(sql`
    SELECT id FROM fin_conversations WHERE user_id = ${userId} AND closed_at IS NULL LIMIT 1
  `);
  const found = (existing.rows as any[])[0];
  if (found?.id) return Number(found.id);

  /*
   * ON CONFLICT against the partial unique index, so two tabs racing here cannot
   * both create a conversation. The loser re-reads the winner's row.
   */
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

/** Load the active conversation and its turns, oldest first. */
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

/**
 * Append one turn.
 *
 * Takes the owner as well as the conversation id so every statement in this module
 * is scoped by user, without exception. The id here always comes from
 * `getOrCreateActiveConversation`, so ownership is already established — but an
 * invariant that holds "except in the two places where the caller happens to have
 * checked" is one refactor from not holding at all.
 */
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
 * Messages that say nothing about what a thread is about.
 *
 * A greeting, a thank-you or an acknowledgement. Matched whole — anchored at both
 * ends — so "hello, why was I charged a fee?" is a perfectly good title and only a
 * bare "hello" is not.
 */
const NOT_A_TOPIC =
  /^(?:h(?:i|ey|ello)|hiya|yo|good\s(?:morning|afternoon|evening|day)|greetings|(?:many\s)?thanks|thank\syou|thanks\sso\smuch|ok(?:ay)?|k|sure|cool|great|nice|alright|got\sit|noted|understood|fine|yes|yeah|yep|no|nope|nothing|never\smind|bye|goodbye|cheers|well\sdone|how\sare\syou|what'?s\sup|sup|test(?:ing)?)$/i;

/**
 * Whether a message is substantive enough to name a conversation after.
 *
 * Punctuation and emoji are removed BEFORE matching rather than absorbed into the
 * pattern's tail. A character range for emoji is the wrong tool — "Hi 👋" broke a range
 * written around U+1F600 because U+1F44B sits below it — and the property escape does
 * not belong inside a list of greeting words either.
 */
export function isTitleWorthy(message: string): boolean {
  const core = message
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/[\s.,!?;:—–-]+$/u, "")
    .trim()
    .replace(/\s+/g, " ");
  // Two characters cannot describe a topic, whatever they are.
  if (core.length < 3) return false;
  return !NOT_A_TOPIC.test(core);
}

/**
 * Name the conversation from its first real question.
 *
 * So a returning customer sees what a thread was about rather than a timestamp.
 * Only set once — a later question does not rewrite the title.
 *
 * A bare greeting is skipped rather than used.
 *
 * The brief for this feature was explicit that a thread should be called something
 * like "Monthly spending review" rather than "Chat 1", and a title of "Hello" fails
 * that test exactly as badly — it distinguishes nothing in a list of conversations.
 * Now that Fin answers a greeting with a greeting instead of volunteering a balance,
 * opening with "Hi" is a normal way for a conversation to start, so this is no longer
 * an edge case.
 *
 * Skipping leaves the title NULL, which means the NEXT message gets the chance. No
 * separate retry is needed: this is called on every turn and only writes when the
 * title is still unset.
 */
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

/**
 * Close the active conversation so the next message starts a fresh one.
 *
 * Closed, not deleted. A customer who escalates tomorrow may need what they said
 * today, and a thread the customer has moved on from is not the same thing as a
 * thread that should be destroyed.
 */
export async function startNewConversation(userId: string): Promise<void> {
  await ensureFinSchema();
  await db.execute(sql`
    UPDATE fin_conversations SET closed_at = now(), updated_at = now()
      WHERE user_id = ${userId} AND closed_at IS NULL
  `);
}

/** The turns to replay to the model: most recent, oldest-first. */
export function historyForModel(turns: FinTurn[]): { role: "user" | "assistant"; text: string }[] {
  return turns.slice(-MODEL_HISTORY_TURNS).map((t) => ({ role: t.role, text: t.text }));
}

/** How much of the last message the history list shows. */
const PREVIEW_LENGTH = 110;

/**
 * One line of plain text summarising a reply.
 *
 * Fin's replies carry the small amount of markdown its formatting rules allow — bold
 * for figures, hyphens for rows — and the chat renderer turns those into styled text
 * and aligned amount tables. The history list has no renderer, so it was showing the
 * syntax raw: "Your current balance is **₦500.00**." with the asterisks visible. The
 * markers are removed here rather than in the client because the preview is a server
 * field, and every consumer of it wants the same plain line.
 */
export function previewOf(body: string): string {
  return body
    // Bold and italic markers, keeping what they emphasised.
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|\s)\*(?!\s)(.+?)\*(?=$|[\s.,;:!?])/g, "$1$2")
    // Leading list markers become a separator, so two rows do not run into one word.
    .replace(/(^|\n)\s*[-*]\s+/g, "$1· ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PREVIEW_LENGTH);
}

export interface FinConversationSummary {
  id: number;
  title: string | null;
  /** First line of the most recent message, for the list preview. */
  preview: string | null;
  updatedAt: string;
  createdAt: string;
  messageCount: number;
  active: boolean;
}

/**
 * Every conversation this customer has had, newest first.
 *
 * Ownership is in the WHERE clause, not checked afterwards: a list endpoint that
 * fetches broadly and filters in application code is one refactor away from
 * leaking, and this is somebody's financial conversation history.
 */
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
    // A conversation with no messages is an artefact of opening the screen and
    // leaving — showing it in history would be noise.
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

/**
 * Load one conversation the caller owns.
 *
 * Returns null when the id belongs to somebody else, which the caller must treat
 * as "not found" rather than "forbidden" — telling an attacker that a conversation
 * exists but is not theirs is information they did not have.
 */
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

/**
 * Make an earlier conversation the active one again.
 *
 * Two statements rather than one because the partial unique index permits exactly
 * one open conversation per customer: the current one has to be closed before
 * another can be reopened, or the second UPDATE violates the constraint.
 *
 * Returns false when the id is not the caller's, so the route can answer 404.
 */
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
