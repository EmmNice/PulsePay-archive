/**
 * Finding a transaction by what the customer wrote on it.
 *
 * ## The gap this closes
 *
 * Fin sees the 40 most recent settled transactions, each note truncated at 120 characters
 * (`finContext.ts`). Everything older, or deeper than 40 rows, is aggregate-only. So:
 *
 *   > "Can Fin find a transaction if I give it the remark I put on it?"
 *
 * The honest answer was "only if it is one of the last 40". Ask about the ₦18,000 you sent in
 * June with "landlord balance" on it and Fin had never seen the words — and because it also
 * cannot say *why* it cannot see them, the customer reads a shrug as "that payment does not
 * exist."
 *
 * ## Why this is a pre-fetch and not a tool call
 *
 * Fin is one-shot: the whole context is assembled before a single model call, and the model
 * emits prose that is never parsed. That is deliberate — see the docblock in `fin/actions.ts`
 * on why PulsePay proposes and the model only narrates. Giving the model a database tool would
 * put a language model in the position of authoring a query against a customer's ledger.
 *
 * So the search term is extracted DETERMINISTICALLY from the customer's own words, here, by
 * regex; the route runs an owner-scoped query; and the results arrive as one more context block
 * the model may read but did not choose. Exactly the shape `spendAmountInQuestion` established
 * for the affordability block.
 *
 * ## Why the parser is deliberately reluctant
 *
 * `null` is the right answer for almost every message, and it costs nothing — the prompt simply
 * carries no search block. A parser that guessed a term from any question would run a `LIKE`
 * over the ledger on every turn and, worse, hand Fin a block of unrelated rows labelled "these
 * are what the customer was asking about". A confidently wrong search is more misleading than
 * no search, so an unmatched message returns null and Fin answers as it does today.
 */

/** How many matches are fetched and shown. */
export const MAX_NOTE_SEARCH_RESULTS = 15;

/** Longest search term accepted. Longer inputs are a sentence, not a term. */
const MAX_TERM_LENGTH = 60;

/** Shortest term worth running. One character matches most of the ledger. */
const MIN_TERM_LENGTH = 2;

/**
 * A row matched by narration search.
 *
 * `status` is carried because search deliberately spans unsettled rows too — see the note on
 * `SEARCH_SPANS_ALL_STATUSES` below.
 */
export interface NoteSearchMatch {
  amount: number;
  direction: "in" | "out";
  /** Humanised type, e.g. "Bank transfer". */
  label: string;
  /** The status as recorded. Never restated as an outcome by the caller. */
  status: string;
  /** `YYYY-MM-DD`. */
  date: string;
  /** The narration, truncated the same way every other note is. */
  note: string;
  counterparty: string;
}

export interface NoteSearchResult {
  /** What was searched for, echoed so Fin can name it. */
  term: string;
  matches: NoteSearchMatch[];
  /** True when the ledger held more matches than were fetched. */
  truncated: boolean;
}

/**
 * Search covers EVERY status, unlike the totals.
 *
 * The aggregates are settled-only, and must stay that way — a refunded ₦20,000 bill counted as
 * spending was the most serious factual error Fin has had. But search answers a different
 * question. "What happened to the payment I marked 'school fees'?" is most often asked BECAUSE
 * something went wrong with it, and a search that silently skips the failed row reports that
 * the payment was never made.
 *
 * Safe only because these rows land in their own block, are never added to any total, and carry
 * their real status — which the prompt then requires Fin to state rather than interpret.
 */
export const SEARCH_SPANS_ALL_STATUSES = true;

/**
 * Phrasings that mean "go and look for a transaction", each capturing the term.
 *
 * Ordered most-explicit-first: a message naming a narration outright is a better signal than
 * one that merely says "find". `searchTermInQuestion` takes the first pattern that yields a
 * usable term.
 */
const TERM_PATTERNS: readonly RegExp[] = [
  // "the transaction with the remark school fees", "narration: rent balance", "note said uber"
  /\b(?:remark|remarks|narration|description|note|memo|reference|label)\b\s*(?:of|as|is|was|says?|said|said\s+was|:|=)?\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  // "labelled school fees", "described as rent", "tagged generator"
  /\b(?:labell?ed|described\s+as|tagged|marked|titled)\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  /*
   * "it said generator repair", "I wrote school fees", "I put landlord balance".
   *
   * This is the REPLY pattern, and it is what makes the capability usable in conversation.
   * Fin's no-search branch tells it to ask what the remark said; the customer then answers in
   * exactly these words, not by repeating "find the transaction with remark …". Without this,
   * the follow-up parses to nothing and the search never runs — the feature would only work for
   * customers who happened to phrase their first message like a query.
   *
   * Narrow on purpose: `it said` / `I wrote` / `I put` / `it was` are assertions about wording.
   * A bare reply of just the words is NOT supported — this parser sees one message and cannot
   * tell "generator repair" from any other short remark without the thread.
   */
  /\b(?:it\s+(?:said|says|was|reads?|had)|i\s+(?:wrote|put|typed|used|entered))\s*(?:["“”'‘’]|as\s+|the\s+)?([^"“”'‘’?!.,;]{2,60})/i,
  // "find/search for/look up the transaction for school fees"
  /\b(?:find|search(?:\s+for)?|look\s+(?:for|up)|locate|show\s+me|pull\s+up)\b\s*(?:the\s+|my\s+|any\s+|all\s+)?(?:transactions?|payments?|transfers?|debits?|credits?)?\s*(?:i\s+(?:made|sent|paid)\s*)?(?:for|about|with|where|that\s+(?:says?|said)|to|on)?\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  /*
   * "did I pay for the generator", "did I send anything to mama"
   *
   * `spend`/`spent` are deliberately NOT here. "what did I spend on cable TV last month" is a
   * question about a CATEGORY TOTAL, which Fin already answers from SPENDING BY PERIOD — and
   * routing it through search would return whichever narrations happen to mention "cable tv"
   * and present them as the answer. The verbs kept are the ones that name a single payment.
   */
  /\b(?:did\s+i|have\s+i)\s+(?:ever\s+)?(?:pay|paid|send|sent|buy|bought|transfer(?:red)?)\b\s*(?:for|to|on|anything\s+(?:to|for|on))?\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  // "what was that payment for school fees", "which transfer was for rent"
  /\b(?:what|which)\b[^?]{0,24}\b(?:transactions?|payments?|transfers?|debits?)\b\s*(?:was|were|is|are)?\s*(?:for|about|to|on)\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
];

/**
 * Words that must never become a search term on their own.
 *
 * Two groups. The first is grammar the patterns above can capture when a customer's phrasing
 * runs on ("find the transaction" with nothing after it). The second is the vocabulary of the
 * question itself — "payment", "money", "transaction" — which matches a large share of every
 * ledger and would return a block of noise presented as an answer.
 */
const STOPWORD_TERMS: ReadonlySet<string> = new Set([
  // grammar
  "a", "an", "the", "my", "me", "i", "it", "that", "this", "these", "those", "some", "any",
  "all", "and", "or", "of", "for", "to", "on", "in", "at", "with", "was", "were", "is", "are",
  "be", "been", "did", "do", "does", "have", "has", "had", "one", "ones", "thing", "things",
  "anything", "something", "everything", "there", "here", "out", "up", "down", "please",
  "thanks", "thank", "you", "yes", "no", "not",
  /*
   * The words the customer used to ASK for a search.
   *
   * "find the transaction with remark X" is matched by the narration pattern, which captures X.
   * But when X is too short for that pattern to fire, the broader "find …" pattern matches the
   * same sentence and captures the word `remark` itself — so Fin was handed a search for
   * "remark". These belong here for the same reason "payment" does: they are the vocabulary of
   * the question, never of the answer.
   */
  "remark", "remarks", "narration", "narrations", "description", "descriptions", "note", "notes",
  "memo", "reference", "label", "labels", "labelled", "labeled", "described", "tagged", "marked",
  "titled", "find", "search", "look", "locate", "show", "pull", "says", "said",
  // Interrogatives and prepositions a capture can run into: "find a transaction by its remark".
  "by", "its", "about", "from", "where", "what", "which", "who", "whom", "when", "how", "made",
  "sent", "paid", "pay", "send", "spend", "help",
  /*
   * Vague quantities and judgements, which the "it was …" reply pattern can otherwise capture:
   * "it was a lot" would become a search for "lot".
   *
   * A spurious term is not dangerous — Fin reports it searched and found nothing, and the prompt
   * tells it to offer another attempt — but it is confusing, and these are the phrasings that
   * actually come up.
   */
  "lot", "lots", "little", "plenty", "few", "bit", "fine", "ok", "okay", "good", "bad", "big",
  "small", "sure", "correct", "wrong", "right",
  // the vocabulary of the question
  "transaction", "transactions", "payment", "payments", "transfer", "transfers", "debit",
  "debits", "credit", "credits", "money", "cash", "amount", "amounts", "naira", "balance",
  "spend", "spending", "spent", "history", "statement", "record", "records", "receipt",
  "receipts", "account", "wallet", "bank", "last", "recent", "month", "week", "today",
  "yesterday", "total", "much", "many",
]);

/** Trailing politeness and filler that would otherwise be searched for literally. */
const TRAILING_FILLER = /\s+(?:please|pls|abeg|thanks|thank\s+you|for\s+me|now|again|sef|o|na)$/i;

/**
 * Trailing time qualifiers, which belong to the question rather than to the narration.
 *
 * "did I pay for rent last month" is a search for "rent", not for "rent last month" — nobody
 * writes the period onto the transfer. Left in, the term matches nothing and Fin reports that
 * the customer's whole history contains no such payment, which is the one wrong answer here.
 */
const TRAILING_PERIOD =
  /\s+(?:(?:this|last|past|previous)\s+(?:month|week|year|day)|today|yesterday|so\s+far|to\s+date|recently|ever|before|yet|in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december))$/i;

/**
 * Escape a term for use inside a SQL `LIKE`/`ILIKE` pattern.
 *
 * Without this, a customer searching for "50% off" gets `%` read as a wildcard and matches
 * every row, and "_" likewise. The backslash itself has to go first or it would escape the
 * escapes added after it.
 *
 * The caller is still responsible for parameterising the value — this only neutralises the
 * pattern metacharacters, it is not an injection defence.
 */
export function escapeLikeTerm(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * The narration the customer is asking about, or null.
 *
 * @returns a trimmed term of 2–60 characters, or null when the message is not asking Fin to
 *          look for a transaction. Null is the common case.
 */
export function searchTermInQuestion(message: string): string | null {
  const text = String(message ?? "");
  if (!text.trim()) return null;

  for (const pattern of TERM_PATTERNS) {
    const match = text.match(pattern);
    if (!match?.[1]) continue;
    const term = cleanTerm(match[1]);
    if (term) return term;
  }
  return null;
}

/**
 * Tidy a captured fragment into a term, or reject it.
 *
 * Rejects rather than repairs. A fragment that survives this is something the customer plausibly
 * typed onto a transaction; anything else is better answered by Fin's ordinary context than by a
 * search for the wrong words.
 */
function cleanTerm(raw: string): string | null {
  let term = String(raw)
    // Quotes and stray punctuation the capture may have taken in.
    .replace(/["“”'‘’]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  /*
   * Politeness and time qualifiers, stripped repeatedly — "rent last month please" needs three
   * passes, and each pattern can expose the next.
   */
  let previous = "";
  while (previous !== term) {
    previous = term;
    term = term.replace(TRAILING_FILLER, "").trim();
    term = term.replace(TRAILING_PERIOD, "").trim();
  }

  // Leading grammar the patterns can capture when phrasing runs on: "for the school fees".
  term = term.replace(/^(?:the|a|an|my|any|all|some|of|for|to|on|in|at|with)\s+/i, "").trim();

  if (term.length < MIN_TERM_LENGTH) return null;
  if (term.length > MAX_TERM_LENGTH) term = term.slice(0, MAX_TERM_LENGTH).trim();

  /*
   * A term made only of stopwords is a false positive. Checked word by word so "school fees"
   * survives while "the payment" does not — and so a single-word term that IS a stopword
   * ("money") is refused outright.
   */
  const words = term.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  if (words.every((w) => STOPWORD_TERMS.has(w))) return null;

  /*
   * Digits-only terms are refused. "find the transaction for 5000" is a question about an
   * AMOUNT, and Fin already has the amounts; searching narrations for "5000" would return
   * whatever rows happen to mention it and present them as the answer.
   */
  if (/^[\d\s.,₦]+$/.test(term)) return null;

  return term;
}
