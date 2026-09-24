import { pool } from "../db.js";

export const MEMORY_TURNS = 12;

export const MEMORY_WINDOW_HOURS = 12;

const RETAINED_TURNS_PER_USER = 60;

export interface StoredTurn {
  role: "user" | "assistant";
  text: string;
}

export async function recentTurns(userId: string): Promise<StoredTurn[]> {
  try {
    const { rows } = await pool.query<{ role: string; text: string }>(
      `SELECT role, text FROM support_chat_turns
        WHERE user_id = $1 AND created_at > now() - ($2 || ' hours')::interval
        ORDER BY created_at DESC, id DESC
        LIMIT $3`,
      [userId, String(MEMORY_WINDOW_HOURS), MEMORY_TURNS],
    );
    return rows
      .reverse()
      .map((r) => ({ role: r.role === "assistant" ? ("assistant" as const) : ("user" as const), text: r.text }));
  } catch (err: any) {
    console.warn(`[SupportMemory] could not read history for ${userId}: ${err?.message}`);
    return [];
  }
}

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
    console.warn(`[SupportMemory] could not save history for ${userId}: ${err?.message}`);
  }
}
