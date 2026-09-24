export interface KbEntry {
  id: number;
  question: string;
  answer: string;
  keywords: string;
  category?: string | null;
  priority: number;
}

export interface ScoredEntry {
  entry: KbEntry;
  score: number;
  matched: string[];
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'cannot', 'cant', 'could',
  'did', 'do', 'does', 'doing', 'for', 'from', 'get', 'got', 'had', 'has', 'have', 'he',
  'her', 'his', 'how', 'i', 'if', 'in', 'is', 'it', 'its', 'just', 'me', 'my', 'no', 'not',
  'of', 'on', 'or', 'our', 'out', 'please', 'she', 'should', 'so', 'that', 'the', 'their',
  'them', 'then', 'there', 'they', 'this', 'to', 'up', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your',
]);

export function tokenise(text: string): string[] {
  return (text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9₦\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => {
      if (STOP_WORDS.has(t)) return false;
      if (t.length === 1) return /[0-9]/.test(t);
      return t.length >= 2;
    });
}

export function parseKeywords(keywords: string): string[] {
  return (keywords ?? '')
    .toLowerCase()
    .split(/[,\n]+|\s{2,}/)
    .map((k) => k.trim())
    .filter((k) => k.length >= 2);
}

export function scoreEntry(question: string, entry: KbEntry): ScoredEntry {
  const qTokens = tokenise(question);
  const qLower = (question ?? '').toLowerCase();
  const kws = parseKeywords(entry.keywords);
  const entryQTokens = new Set(tokenise(entry.question));

  let score = 0;
  const matched: string[] = [];

  for (const kw of kws) {
    const isPhrase = kw.includes(' ');
    const hit = isPhrase ? qLower.includes(kw) : qTokens.includes(kw);
    if (hit) {
      score += isPhrase ? 10 : 6;
      matched.push(kw);
    }
  }
  for (const t of qTokens) {
    if (entryQTokens.has(t) && !matched.includes(t)) {
      score += 1;
      matched.push(t);
    }
  }

  return { entry, score: score > 0 ? score + entry.priority : 0, matched };
}

export const MIN_MATCH_SCORE = 6;

export const MAX_CURATED = 3;

export function selectEntries(
  question: string,
  entries: readonly KbEntry[],
  limit = MAX_CURATED,
): ScoredEntry[] {
  return entries
    .map((e) => scoreEntry(question, e))
    .filter((s) => s.score >= MIN_MATCH_SCORE)
    .sort((a, b) => b.score - a.score || b.entry.priority - a.entry.priority || a.entry.id - b.entry.id)
    .slice(0, limit);
}

export function formatCuratedAnswers(selected: readonly ScoredEntry[]): string {
  if (selected.length === 0) return '';
  return selected
    .map((s, i) => `${i + 1}. Q: ${s.entry.question}\n   A: ${s.entry.answer}`)
    .join('\n\n');
}
