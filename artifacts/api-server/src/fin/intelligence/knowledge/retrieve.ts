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
 * "40% monthly returns", "turn ₦50k into ₦200k in a week", "5% daily profit": a promised return of
 * 5% or more a month (or any daily or weekly percentage) on an investment. No legitimate Nigerian
 * investment pays that.
 */
export function promisesUnrealisticReturn(text: string): boolean {
  const pct = /(\d+(?:\.\d+)?)\s*%\s*(?:(?:per|a|every|each)\s+)?(day|daily|week|weekly|month|monthly)\b[^.?!]*\b(?:return|returns|profit|roi|interest|pay|pays)\b|\b(?:return|returns|profit|roi|pays?)\b[^.?!]*?(\d+(?:\.\d+)?)\s*%\s*(?:(?:per|a|every|each)\s+)?(day|daily|week|weekly|month|monthly)\b/.exec(text);
  if (pct) {
    const value = Number(pct[1] ?? pct[3]);
    const period = pct[2] ?? pct[4] ?? "";
    if (/day|week/.test(period)) return value > 0;
    if (value >= 5 && !/\b(?:loan|borrow|owe|lender|repay)\b/.test(text)) return true;
  }
  // "turn ₦50k into ₦200k in a week", "double my money in 30 days".
  return /\b(?:turn|grow|make)\b[^.?!]*\binto\b[^.?!]*\b(?:in|within)\s+(?:a|one|\d+)\s*(?:day|days|week|weeks|month)\b/.test(text);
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
  const unrealistic = promisesUnrealisticReturn(text);
  for (const entry of KNOWLEDGE) {
    let score = 0;
    // A promised return far above anything legitimate is the defining sign of a Ponzi scheme,
    // whatever words are used around it.
    if (unrealistic && entry.id === "ponzi-warning") score += 4;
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
