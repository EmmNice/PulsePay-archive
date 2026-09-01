/**
 * Choosing which curated answers to put in front of the model.
 *
 * ## Why keyword scoring and not embeddings
 *
 * There is no pgvector in this database and no embedding pipeline. Adding one to serve a
 * support corpus of a few hundred answers would be a large amount of machinery for a small
 * amount of recall — and it would cost a model call on every single question, on a path that
 * already pays for one.
 *
 * The deciding reason is different though: keyword scoring is EXPLAINABLE. When an operator
 * asks "why did it answer that", this returns a score over named keywords that can be shown
 * in the admin console. A cosine distance cannot be explained to the person responsible for
 * the answer being right, and a support team that cannot understand why their assistant said
 * something will not trust it.
 *
 * ## Pure by design
 *
 * No database, no React, no imports from the server. The scoring is the part worth pinning
 * with tests, and it can be exercised directly.
 */

export interface KbEntry {
  id: number;
  question: string;
  answer: string;
  /** Comma- or space-separated terms the operator wants to match on. */
  keywords: string;
  category?: string | null;
  priority: number;
}

export interface ScoredEntry {
  entry: KbEntry;
  score: number;
  /** Which terms matched, so the admin console can explain a match. */
  matched: string[];
}

/**
 * Words carrying no retrieval signal.
 *
 * Support questions are short and mostly function words — "how do I", "can I", "what is the".
 * Without this, "how do I fund my wallet" and "how do I freeze my card" share four tokens and
 * every entry scores alike.
 */
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'cannot', 'cant', 'could',
  'did', 'do', 'does', 'doing', 'for', 'from', 'get', 'got', 'had', 'has', 'have', 'he',
  'her', 'his', 'how', 'i', 'if', 'in', 'is', 'it', 'its', 'just', 'me', 'my', 'no', 'not',
  'of', 'on', 'or', 'our', 'out', 'please', 'she', 'should', 'so', 'that', 'the', 'their',
  'them', 'then', 'there', 'they', 'this', 'to', 'up', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your',
]);

/**
 * Break text into comparable terms.
 *
 * Deliberately keeps digits: "tier 2", "₦10", "24 hours" and "9psb" all carry real meaning in
 * this domain, and a tokeniser that drops them would lose the most specific part of the
 * question. Two characters minimum, so "I" and "a" go without needing to be listed.
 */
export function tokenise(text: string): string[] {
  return (text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9₦\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => {
      if (STOP_WORDS.has(t)) return false;
      /*
       * A single DIGIT is kept, where a single letter is not.
       *
       * The two-character floor was dropping the "2" from "tier 2" — one of the most common
       * support questions there is, and the digit is the entire identifying part of it. Same
       * for "tier 1", "tier 3". A lone letter carries no meaning and stays filtered.
       */
      if (t.length === 1) return /[0-9]/.test(t);
      return t.length >= 2;
    });
}

/** An operator's keyword field, split on commas or whitespace. */
export function parseKeywords(keywords: string): string[] {
  return (keywords ?? '')
    .toLowerCase()
    .split(/[,\n]+|\s{2,}/)
    .map((k) => k.trim())
    .filter((k) => k.length >= 2);
}

/**
 * Score one entry against a question.
 *
 * Three signals, weighted by how deliberate each one is:
 *
 *   - **A multi-word operator PHRASE appearing in the question: 10.** The strongest signal
 *     available, because a phrase is unambiguous — somebody chose "charged twice" precisely to
 *     catch this question, and it cannot be hit by accident.
 *   - **A single-word operator keyword matching a question token: 6.** Deliberate curation, but
 *     one word is easier to collide with, so it scores below a phrase. Still above the match
 *     threshold on its own: an operator writing the keyword "airtime" must reach "airtime not
 *     received" without having to guess the customer's whole sentence.
 *   - **A question-token appearing in the entry's own question text: 1.** Incidental overlap,
 *     not curation. A tie-breaker only, and never enough to qualify on its own.
 *
 * The phrase/single-word split was wrong in the first implementation — both paths scored 10, so
 * a one-word keyword ranked equal to a curated phrase. A test comparing the two caught it.
 *
 * `priority` is added last so an operator can force an entry to win a close contest without
 * deleting its competitor.
 */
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

/**
 * How strong a match has to be before it is shown to the model.
 *
 * Six — exactly one deliberate single-word keyword, and nothing less.
 *
 * Set above the incidental-overlap band on purpose. Several shared ordinary words still score
 * only 1 each, and feeding the model a "curated answer" that merely shares a word with the
 * question is worse than feeding it nothing: it presents an unrelated answer as authoritative,
 * and the prompt instructs the model to prefer curated content over its own knowledge. An empty
 * result lets the assistant fall back to what it does know, which is the safer failure.
 *
 * Set no higher, because an operator must be able to reach an entry with one good keyword. A
 * threshold that demanded a phrase would make the corpus feel arbitrary to the people writing
 * it, and a training surface nobody trusts does not get used.
 */
export const MIN_MATCH_SCORE = 6;

/**
 * How many entries reach the prompt.
 *
 * Three. Enough to cover a question that legitimately spans two topics, few enough that the
 * curated block cannot crowd out the behaviour rules that follow it — those rules are what
 * stop the assistant quoting balances or promising refunds, and they must not be diluted by
 * volume.
 */
export const MAX_CURATED = 3;

/** The best entries for a question, strongest first. Empty when nothing matches well. */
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

/**
 * Render the selected entries for the system prompt.
 *
 * Numbered and labelled Q/A rather than pasted as prose, so the model can tell where one
 * curated answer ends and the next begins — and so a single entry cannot read as a general
 * instruction about how to behave.
 */
export function formatCuratedAnswers(selected: readonly ScoredEntry[]): string {
  if (selected.length === 0) return '';
  return selected
    .map((s, i) => `${i + 1}. Q: ${s.entry.question}\n   A: ${s.entry.answer}`)
    .join('\n\n');
}
