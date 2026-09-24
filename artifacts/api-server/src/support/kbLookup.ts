import { pool } from "../db.js";
import {
  formatCuratedAnswers,
  selectEntries,
  type KbEntry,
  type ScoredEntry,
} from "./knowledgeBase.js";

const MAX_CORPUS_SCANNED = 1000;

export interface CuratedLookup {
  text: string;
  selected: ScoredEntry[];
}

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
    console.warn(
      "[SupportKB] could not read the answer corpus, falling back to built-in knowledge:",
      err instanceof Error ? err.message : err,
    );
    return { text: "", selected: [] };
  }
}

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
