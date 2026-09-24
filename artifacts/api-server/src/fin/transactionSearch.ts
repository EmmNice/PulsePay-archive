export const MAX_NOTE_SEARCH_RESULTS = 15;

const MAX_TERM_LENGTH = 60;

const MIN_TERM_LENGTH = 2;

export interface NoteSearchMatch {
  amount: number;
  direction: "in" | "out";
  label: string;
  status: string;
  date: string;
  note: string;
  counterparty: string;
}

export interface NoteSearchResult {
  term: string;
  matches: NoteSearchMatch[];
  truncated: boolean;
}

export const SEARCH_SPANS_ALL_STATUSES = true;

const TERM_PATTERNS: readonly RegExp[] = [
  /\b(?:remark|remarks|narration|description|note|memo|reference|label)\b\s*(?:of|as|is|was|says?|said|said\s+was|:|=)?\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  /\b(?:labell?ed|described\s+as|tagged|marked|titled)\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  /\b(?:it\s+(?:said|says|was|reads?|had)|i\s+(?:wrote|put|typed|used|entered))\s*(?:["“”'‘’]|as\s+|the\s+)?([^"“”'‘’?!.,;]{2,60})/i,
  /\b(?:find|search(?:\s+for)?|look\s+(?:for|up)|locate|show\s+me|pull\s+up)\b\s*(?:the\s+|my\s+|any\s+|all\s+)?(?:transactions?|payments?|transfers?|debits?|credits?)?\s*(?:i\s+(?:made|sent|paid)\s*)?(?:for|about|with|where|that\s+(?:says?|said)|to|on)?\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  /\b(?:did\s+i|have\s+i)\s+(?:ever\s+)?(?:pay|paid|send|sent|buy|bought|transfer(?:red)?)\b\s*(?:for|to|on|anything\s+(?:to|for|on))?\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
  /\b(?:what|which)\b[^?]{0,24}\b(?:transactions?|payments?|transfers?|debits?)\b\s*(?:was|were|is|are)?\s*(?:for|about|to|on)\s*["“”'‘’]?([^"“”'‘’?!.,;]{2,60})/i,
];

const STOPWORD_TERMS: ReadonlySet<string> = new Set([
  "a", "an", "the", "my", "me", "i", "it", "that", "this", "these", "those", "some", "any",
  "all", "and", "or", "of", "for", "to", "on", "in", "at", "with", "was", "were", "is", "are",
  "be", "been", "did", "do", "does", "have", "has", "had", "one", "ones", "thing", "things",
  "anything", "something", "everything", "there", "here", "out", "up", "down", "please",
  "thanks", "thank", "you", "yes", "no", "not",
  "remark", "remarks", "narration", "narrations", "description", "descriptions", "note", "notes",
  "memo", "reference", "label", "labels", "labelled", "labeled", "described", "tagged", "marked",
  "titled", "find", "search", "look", "locate", "show", "pull", "says", "said",
  "by", "its", "about", "from", "where", "what", "which", "who", "whom", "when", "how", "made",
  "sent", "paid", "pay", "send", "spend", "help",
  "lot", "lots", "little", "plenty", "few", "bit", "fine", "ok", "okay", "good", "bad", "big",
  "small", "sure", "correct", "wrong", "right",
  "transaction", "transactions", "payment", "payments", "transfer", "transfers", "debit",
  "debits", "credit", "credits", "money", "cash", "amount", "amounts", "naira", "balance",
  "spend", "spending", "spent", "history", "statement", "record", "records", "receipt",
  "receipts", "account", "wallet", "bank", "last", "recent", "month", "week", "today",
  "yesterday", "total", "much", "many",
]);

const TRAILING_FILLER = /\s+(?:please|pls|abeg|thanks|thank\s+you|for\s+me|now|again|sef|o|na)$/i;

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
