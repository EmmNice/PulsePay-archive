/**
 * What the assistant was told, and what it answered.
 *
 * ## Why the server has to hold this
 *
 * The support chat's history used to be the client's React state and nothing else. The route
 * accepted whatever the app sent, which meant memory survived exactly as long as the screen did:
 * navigate away and back, or reload the app, and the next message arrived with an empty history and
 * the assistant started the conversation over. From the customer's side that is indistinguishable
 * from the assistant ignoring them — and it is what they saw, twice, after the history was
 * plumbed through to the model.
 *
 * Holding it server-side also removes a smaller problem: client-supplied history is spoofable, so
 * "what the assistant previously said" was whatever the caller claimed it said.
 *
 * ## Bounded on purpose
 *
 * A rolling WINDOW rather than a conversation object, because a support chat has no moment where the
 * customer declares the conversation over — Fin has an explicit "new chat", this does not. Twelve
 * hours is long enough to cover a customer who comes back after sleeping on it, short enough that
 * last week's electricity question does not colour today's card question.
 *
 * Every write is best-effort. A memory that cannot be saved must not cost the customer their answer.
 */
import { pool } from "../db.js";

/** Turns to replay. Matches SUPPORT_HISTORY_TURNS, which is what the model is given. */
export const MEMORY_TURNS = 12;

/** How far back a turn stays relevant. */
export const MEMORY_WINDOW_HOURS = 12;

/**
 * Rows kept per customer before the oldest are dropped.
 *
 * Pruned on write rather than by a scheduled job: the table only grows when someone is talking to
 * the assistant, so the moment of growth is the cheapest moment to trim it, and a support chat log
 * has no value as an archive — the record that matters is the CASE, which is stored elsewhere and
 * keeps its own transcript.
 */
const RETAINED_TURNS_PER_USER = 60;

export interface StoredTurn {
  role: "user" | "assistant";
  text: string;
}

/**
 * This customer's recent turns, oldest first, ready to hand to the model.
 *
 * Returns an empty array on any failure. The caller then falls back to the client's copy, so a
 * database problem degrades memory rather than breaking the chat.
 */
export async function recentTurns(userId: string): Promise<StoredTurn[]> {
  try {
    const { rows } = await pool.query<{ role: string; text: string }>(
      `SELECT role, text FROM support_chat_turns
        WHERE user_id = $1 AND created_at > now() - ($2 || ' hours')::interval
        ORDER BY created_at DESC, id DESC
        LIMIT $3`,
      [userId, String(MEMORY_WINDOW_HOURS), MEMORY_TURNS],
    );
    // Read newest-first so the LIMIT keeps the most recent turns, then flipped for the model.
    return rows
      .reverse()
      .map((r) => ({ role: r.role === "assistant" ? ("assistant" as const) : ("user" as const), text: r.text }));
  } catch (err: any) {
    console.warn(`[SupportMemory] could not read history for ${userId}: ${err?.message}`);
    return [];
  }
}

/**
 * Record the exchange that just happened.
 *
 * Both turns in one call, in order, so a reply can never be stored without the question that
 * prompted it — which would replay to the model as the assistant volunteering something.
 */
export async function appendTurns(userId: string, turns: StoredTurn[]): Promise<void> {
  const usable = turns.filter((t) => t.text.trim().length > 0);
  if (usable.length === 0) return;

  try {
    for (const turn of usable) {
      await pool.query(
        `INSERT INTO support_chat_turns (user_id, role, text) VALUES ($1, $2, $3)`,
        [userId, turn.role, turn.text.trim()],
      );
    }

    /*
     * Trim by id rather than by age. Age alone would let one very long conversation grow without
     * limit inside the window, which is the case a per-user cap exists to bound.
     */
    await pool.query(
      `DELETE FROM support_chat_turns
        WHERE user_id = $1
          AND id NOT IN (
            SELECT id FROM support_chat_turns
             WHERE user_id = $1
             ORDER BY created_at DESC, id DESC
             LIMIT $2
          )`,
      [userId, RETAINED_TURNS_PER_USER],
    );
  } catch (err: any) {
    // Logged, never thrown: the customer already has their answer by the time this runs.
    console.warn(`[SupportMemory] could not save history for ${userId}: ${err?.message}`);
  }
}
