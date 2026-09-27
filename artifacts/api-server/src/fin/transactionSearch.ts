// Turning "find the transfer I described as food stuff" into something a WHERE clause can use.
//
// ## What this is for
//
// A customer sends money and types a note on it — "food stuff", "rent for August", "school fees".
// Weeks later the note is the only thing they remember. Not the amount, not the date, and often not
// the name of the person, because they were paying an account number somebody sent them. So the
// question arrives as "can you find the receipt where I wrote food?", and the answer has to be who
// received it, at which bank, and when.
//
// This module does the first half: recover the words the customer means to search for. The second
// half — name, bank, time — is `fin/counterparties.ts` and `ai/finPeriods.ts`.
//
// ## Why regexes and not the model
//
// The model never touches the database. It is handed a result set that the application computed, so
// the term has to be extracted here, from the customer's sentence, before any query runs. That means
// the extraction is allowed to be imperfect — a wrong term produces "I searched and found nothing",
// which the prompt explicitly forbids Fin from reporting as "that payment does not exist".

export const MAX_NOTE_SEARCH_RESULTS = 15;

const MAX_TERM_LENGTH = 60;

const MIN_TERM_LENGTH = 2;

/** How many terms one question may be turned into, counting the first. See `searchTermCandidates`. */
export const MAX_SEARCH_TERM_CANDIDATES = 2;

export interface NoteSearchMatch {
  amount: number;
  direction: "in" | "out";
  label: string;
  status: string;
  date: string;
  /**
   * Lagos wall-clock time of day, "14:35 (WAT)".
   *
   * Separate from `date` because customers ask "what time did it go?" and a bare calendar date
   * cannot answer it. Both are rendered: the date locates the receipt, the time distinguishes two
   * transfers on the same day.
   */
  timeOfDay: string;
  note: string;
  counterparty: string;
  /**
   * The recipient's bank, when the transaction was an external transfer.
   *
   * Empty for anything else. An internal PulsePay transfer has no second bank, and a bill or an
   * airtime top-up has no bank at all — filling this in for them would be an invention.
   */
  bank: string;
}

export interface NoteSearchResult {
  term: string;
  matches: NoteSearchMatch[];
  truncated: boolean;
}

export const SEARCH_SPANS_ALL_STATUSES = true;

/**
 * The nouns a customer uses for the text they typed on a transaction.
 *
 * Plural forms are listed because "what did the notes say" is as common as "what did the note say",
 * and a chain of them is listed because people hedge: "the description or note", "the remark/memo".
 */
const NOTE_WORD =
  "remarks?|narrations?|descriptions?|notes?|memos?|references?|labels?|captions?|comments?|wordings?";

const NOTE_WORD_CHAIN = `(?:${NOTE_WORD})(?:\\s*(?:,|\\/|\\bor\\b|\\band\\b)\\s*(?:${NOTE_WORD}))*`;

/**
 * Words that sit between the noun and the text itself.
 *
 * "with" is the one that matters most and was missing: "any receipt with the description food" put
 * "with the description food" through as the search term and matched nothing. Every alternative here
 * is anchored with `\b` at the call site, so `as` cannot swallow the first two letters of "ask".
 */
const CONNECTOR =
  "of|as|is|was|were|says?|said|saying|reads?|read|containing|contains?|with|having|has|had|have|" +
  "like|matching|about|for|showing|shows?|that\\s+says?|which\\s+says?|that\\s+reads?";

/** "the", "any", "my" — and "the word", "the text" — between the connector and the term. */
const FILLER_BEFORE_TERM =
  "(?:\\s+(?:the|a|an|any|all|some|my)\\b)?" +
  "(?:\\s+(?:word|words|text|wording)\\b)?" +
  "(?:\\s+(?:of|as|is|was|says?|said|with|like|for)\\b)?";

/** The text being searched for, up to the first punctuation that ends a clause. */
const TERM_CAPTURE = "\\s*[\"“”'‘’]?([^\"“”'‘’?!.,;]{2,60})";

/**
 * Nouns a customer uses for the transaction itself.
 *
 * "receipt" belongs here: it is the word most people reach for, and without it "find any receipt
 * with food in it" extracted "receipt with food in it" as the thing to search for.
 */
const RECORD_NOUN =
  "transactions?|payments?|transfers?|debits?|credits?|receipts?|records?|entr(?:y|ies)|items?";

const TERM_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\b${NOTE_WORD_CHAIN}\\b` +
      `(?:\\s*[:=]|\\s+(?:${CONNECTOR})\\b)?` +
      FILLER_BEFORE_TERM +
      TERM_CAPTURE,
    "i",
  ),
  /\b(?:labell?ed|described\s+as|tagged|marked|titled)\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  /\b(?:it\s+(?:said|says|was|reads?|had)|i\s+(?:wrote|put|typed|used|entered))\s*(?:["“”'‘’]|as\s+|the\s+)?([^"“”'‘’?!.,;]{2,60})/i,
  new RegExp(
    `\\b(?:find|search(?:\\s+for)?|look\\s+(?:for|up)|locate|show\\s+me|pull\\s+up|check\\s+for)\\b` +
      `\\s*(?:the\\s+|my\\s+|any\\s+|all\\s+|every\\s+)?(?:${RECORD_NOUN})?` +
      `\\s*(?:i\\s+(?:made|sent|paid)\\s*)?` +
      `(?:\\s*(?:${CONNECTOR})\\b)?` +
      FILLER_BEFORE_TERM +
      TERM_CAPTURE,
    "i",
  ),
  new RegExp(
    `\\b(?:did\\s+i|have\\s+i)\\s+(?:ever\\s+)?` +
      `(?:pay|paid|send|sent|buy|bought|transfer(?:red)?)\\b` +
      `\\s*(?:for|to|on|anything\\s+(?:to|for|on))?` +
      TERM_CAPTURE,
    "i",
  ),
  new RegExp(
    `\\b(?:what|which)\\b[^?]{0,24}\\b(?:${RECORD_NOUN})\\b` +
      `\\s*(?:was|were|is|are)?\\s*(?:for|about|to|on)` +
      TERM_CAPTURE,
    "i",
  ),
];

const STOPWORD_TERMS: ReadonlySet<string> = new Set([
  "a", "an", "the", "my", "me", "i", "it", "that", "this", "these", "those", "some", "any",
  "all", "and", "or", "of", "for", "to", "on", "in", "at", "with", "was", "were", "is", "are",
  "be", "been", "did", "do", "does", "have", "has", "had", "one", "ones", "thing", "things",
  "anything", "something", "everything", "there", "here", "out", "up", "down", "please",
  "thanks", "thank", "you", "yes", "no", "not",
  "remark", "remarks", "narration", "narrations", "description", "descriptions", "note", "notes",
  "memo", "memos", "reference", "references", "label", "labels", "labelled", "labeled",
  "described", "tagged", "marked", "titled", "caption", "captions", "comment", "comments",
  "wording", "wordings", "word", "words", "text",
  "find", "search", "look", "locate", "show", "pull", "says", "said", "say", "saying", "check",
  "by", "its", "about", "from", "where", "what", "which", "who", "whom", "when", "how", "made",
  "sent", "paid", "pay", "send", "spend", "help", "can", "could", "would", "should", "please",
  "lot", "lots", "little", "plenty", "few", "bit", "fine", "ok", "okay", "good", "bad", "big",
  "small", "sure", "correct", "wrong", "right",
  "transaction", "transactions", "payment", "payments", "transfer", "transfers", "debit",
  "debits", "credit", "credits", "money", "cash", "amount", "amounts", "naira", "balance",
  "spend", "spending", "spent", "history", "statement", "record", "records", "receipt",
  "receipts", "entry", "entries", "item", "items",
  "account", "wallet", "bank", "last", "recent", "month", "week", "today",
  "yesterday", "total", "much", "many",
]);

const TRAILING_FILLER =
  /\s+(?:please|pls|abeg|thanks|thank\s+you|for\s+me|now|again|sef|o|na|in\s+it|in\s+there|on\s+it|inside|instead)$/i;

const TRAILING_PERIOD =
  /\s+(?:(?:this|last|past|previous)\s+(?:month|week|year|day)|today|yesterday|so\s+far|to\s+date|recently|ever|before|yet|in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december))$/i;

export function escapeLikeTerm(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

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
 * The term to search for, plus a narrower one to fall back to.
 *
 * The capture group is greedy up to the first clause-ending punctuation, because a real narration is
 * often several words — "rent for August", "school fees balance". The cost is that a chatty sentence
 * produces a term with the rest of the sentence stuck to it, and an ILIKE for the whole thing matches
 * nothing even though the narration is sitting right there.
 *
 * So the second candidate is the leading run of words that are not filler: "food for my sister" tried
 * whole, then "food". Widest-first, because the wider term is the more precise answer when it hits —
 * a customer who wrote "rent for August" should not be shown every row containing "rent".
 *
 * Capped at `MAX_SEARCH_TERM_CANDIDATES`. This costs one extra query on the turns where the first
 * term missed, and nothing at all on the turns where it hit.
 */
export function searchTermCandidates(message: string): string[] {
  const primary = searchTermInQuestion(message);
  if (!primary) return [];

  const candidates = [primary];

  const narrowed = leadingContentPhrase(primary);
  if (narrowed && narrowed !== primary) candidates.push(narrowed);

  return candidates.slice(0, MAX_SEARCH_TERM_CANDIDATES);
}

/** The words at the start of a term, up to the first stopword. Null when that is the whole term. */
function leadingContentPhrase(term: string): string | null {
  const words = term.split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;

  const kept: string[] = [];
  for (const word of words) {
    if (STOPWORD_TERMS.has(word.toLowerCase())) break;
    kept.push(word);
  }

  if (kept.length === 0 || kept.length === words.length) return null;
  return kept.join(" ");
}

/**
 * Transfers whose narration matched but whose ledger row did not.
 *
 * Both searches run — `transactions.note`, which is a sentence PulsePay composed around the
 * customer's words, and `bank_transfers.narration`, which is the words themselves. Most transfers
 * match in both, so the second set has to be reduced to what the first missed or the customer is
 * shown the same payment twice and concludes they paid twice.
 *
 * The ledger row is the one kept when both match: it carries the settled status and the balance the
 * rest of Fin's arithmetic agrees with.
 */
export function transfersMissingFromLedger<T extends { id: number }>(
  ledgerRows: ReadonlyArray<{ gatewayTransactionReference?: string | null }>,
  transfers: readonly T[],
): T[] {
  const alreadyListed = new Set(
    ledgerRows
      .map((r) => r.gatewayTransactionReference?.match(/^PP-XFER-(\d+)$/)?.[1])
      .filter((v): v is string => Boolean(v)),
  );
  return transfers.filter((t) => !alreadyListed.has(String(t.id)));
}

function cleanTerm(raw: string): string | null {
  let term = String(raw)
    .replace(/["“”'‘’]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let previous = "";
  while (previous !== term) {
    previous = term;
    term = term.replace(TRAILING_FILLER, "").trim();
    term = term.replace(TRAILING_PERIOD, "").trim();
  }

  term = term.replace(/^(?:the|a|an|my|any|all|some|of|for|to|on|in|at|with)\s+/i, "").trim();

  if (term.length < MIN_TERM_LENGTH) return null;
  if (term.length > MAX_TERM_LENGTH) term = term.slice(0, MAX_TERM_LENGTH).trim();

  const words = term.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  if (words.every((w) => STOPWORD_TERMS.has(w))) return null;

  if (/^[\d\s.,₦]+$/.test(term)) return null;

  return term;
}
