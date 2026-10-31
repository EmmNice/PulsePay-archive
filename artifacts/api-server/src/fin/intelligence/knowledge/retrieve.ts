import { KNOWLEDGE, type KnowledgeEntry, type KnowledgeTopic } from "./entries.js";

export interface RetrievedKnowledge {
  entry: KnowledgeEntry;
  score: number;
  /** Past its review date: still used, but Fin says it may be out of date. */
  stale: boolean;
}

const MIN_SCORE = 2;
const MAX_RESULTS = 3;

function normalise(text: string): string {
  return ` ${text.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9%/'\s-]/g, " ").replace(/\s+/g, " ")} `;
}

function escape(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pick the entries that answer this message.
 *
 * A keyword phrase scores by its word count (a matched phrase is a stronger signal than a single
 * word), and a topic the planner already detected adds one. Deterministic, so the benchmark can
 * assert exactly which entries a question retrieves.
 */
export function retrieveKnowledge(
  message: string,
  opts: { topics?: readonly KnowledgeTopic[]; now?: Date; limit?: number } = {},
): RetrievedKnowledge[] {
  const text = normalise(message);
  const now = opts.now ?? new Date();
  const topics = new Set(opts.topics ?? []);
  const scored: RetrievedKnowledge[] = [];
  for (const entry of KNOWLEDGE) {
    let score = 0;
    for (const kw of entry.keywords) {
      const re = new RegExp(`(?:^|[^a-z0-9])${escape(kw.toLowerCase())}(?:$|[^a-z0-9])`);
      if (re.test(text)) score += kw.trim().split(/\s+/).length + 1;
    }
    if (score > 0 && entry.topics.some((t) => topics.has(t))) score += 1;
    if (score >= MIN_SCORE) {
      scored.push({ entry, score, stale: now.toISOString().slice(0, 10) > entry.reviewAfter });
    }
  }
  return scored
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0, opts.limit ?? MAX_RESULTS);
}
