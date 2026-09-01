/**
 * Reading the trainable answer corpus and choosing what to show the model.
 *
 * The scoring lives in `knowledgeBase.ts` and is pure. This is the thin database shell around
 * it: load the active entries, score them, record that they were used.
 *
 * ## Never throws
 *
 * Every failure returns "no curated answers". The support assistant worked before this corpus
 * existed and must keep working if it cannot be read — a missing table, a permissions problem,
 * a slow query. Degrading to the built-in knowledge is invisible to the customer; failing the
 * whole reply because a knowledge-base lookup went wrong is not.
 */
import { pool } from "../db.js";
import {
  formatCuratedAnswers,
  selectEntries,
  type KbEntry,
  type ScoredEntry,
} from "./knowledgeBase.js";

/**
 * How many entries are scored per question.
 *
 * The whole active corpus is loaded and scored in process rather than filtered in SQL. That is
 * the right trade at this size: a support corpus is hundreds of rows, not millions, and doing
 * the scoring in TypeScript is what lets it be a pure, unit-tested function that the admin
 * console can also run to explain a match. A `LIKE`-based SQL filter could not produce the
 * same score, so the console would explain a match the assistant did not actually make.
 *
 * The cap exists so a runaway corpus cannot turn every support question into an unbounded
 * read. If it is ever reached, the fix is real retrieval, not a bigger number.
 */
const MAX_CORPUS_SCANNED = 1000;

export interface CuratedLookup {
  /** Formatted for the system prompt. Empty string when nothing matched well enough. */
  text: string;
  /** What matched, for logging and for the admin console's explanation view. */
  selected: ScoredEntry[];
}

/** Score the active corpus against a question and format the winners. */
export async function findCuratedAnswers(question: string): Promise<CuratedLookup> {
  try {
    const { rows } = await pool.query<KbEntry>(
      `SELECT id, question, answer, keywords, category, priority
         FROM support_kb_entries
        WHERE is_active = TRUE
        ORDER BY priority DESC, id ASC
        LIMIT $1`,
      [MAX_CORPUS_SCANNED],
    );
    const selected = selectEntries(question, rows);
    return { text: formatCuratedAnswers(selected), selected };
  } catch (err) {
    /*
     * Swallowed deliberately. See the module docblock: the assistant predates this corpus and
     * must not depend on it. Warned rather than silent, because a corpus that is never
     * readable is a feature quietly doing nothing.
     */
    console.warn(
      "[SupportKB] could not read the answer corpus, falling back to built-in knowledge:",
      err instanceof Error ? err.message : err,
    );
    return { text: "", selected: [] };
  }
}

/**
 * Record that these entries were served.
 *
 * Fire-and-forget: this is analytics, and the customer's reply must not wait on it or fail
 * with it. The count is what tells support which curated answers are doing the work — and more
 * usefully, which ones are never matched and are therefore written in words no customer uses.
 */
export function recordCuratedUse(selected: readonly ScoredEntry[]): void {
  if (selected.length === 0) return;
  const ids = selected.map((s) => s.entry.id);
  void pool
    .query(
      `UPDATE support_kb_entries
          SET times_served = times_served + 1, updated_at = now()
        WHERE id = ANY($1)`,
      [ids],
    )
    .catch((err) => {
      console.warn(
        "[SupportKB] could not record usage:",
        err instanceof Error ? err.message : err,
      );
    });
}
