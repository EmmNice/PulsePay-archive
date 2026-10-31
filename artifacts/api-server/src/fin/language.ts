/**
 * Whether a message is written in Nigerian Pidgin, so Fin answers in kind.
 *
 * The rule is: Pidgin only when the customer actually wrote or spoke Pidgin. English is the default,
 * and a false "Pidgin" is the worse mistake, because a customer who did not speak it is answered in a
 * register they never chose. So the detector errs towards English:
 *
 *   - Contractions are expanded first. "I don't" used to read as Pidgin "I don", and voice
 *     transcripts are full of "don't".
 *   - Words that are also everyday English ("go", "am", "plenty", "fit") no longer count at all.
 *   - "How far" counts only as the greeting ("How far, …"), not in "how far can my money go".
 *   - One unmistakable marker ("abeg", "wetin", "I don pay", "my money dey") is enough. Otherwise two
 *     different weaker markers are needed.
 */

/** Unmistakable Pidgin. Each on its own decides the message. */
const STRONG: readonly RegExp[] = [
  /\b(?:abeg|wetin|wahala|una|abi|oya|shey|sabi|pikin|wahala|nawa|chop)\b/,
  /\bno vex\b/,
  /\bna wa\b/,
  /^\W*how far\b(?=\s*(?:[,.!?]|$|o\b|my\b|bros?\b|boss\b|sis\b))/,
  // "I don pay", "you don spend", "e don land": "don" as the perfect-tense marker.
  /\b(?:i|you|e|we|dem|una|im|she|he|it)\s+don\s+(?!t\b)[a-z]{2,}/,
  // "my money dey", "I dey owe", "e dey work": "dey" after its subject.
  /\b(?:i|you|e|we|dem|una|im|she|he|it|money|salary|balance|account|card|wallet)\s+dey\b/,
  /\bmake\s+(?:i|we|una|dem)\b/,
  /\bna\s+(?:im|so|wetin|how|why|who|which|the|my|your|e)\b/,
  /\b(?:i|you|we|dem)\s+(?:no|go)\s+fit\b/,
  /\bwey\b/,
  // "I wan gather 200k", "dem wan borrow me": "wan" is "want to".
  /\b(?:i|we|dem|e|you|una|loan app|he|she)\s+wan\s+[a-z]{2,}/,
  // "How I go take manage…", "how much I go pay back": "go" as the future marker.
  /\bhow (?:much |many )?(?:i|we|e|dem|una) go\s+(?!about\b|to\b)[a-z]{2,}/,
  /\b(?:i|we|dem|una) go\s+(?:pay|dey|fit|save|clear|do|get|take|return|spend|buy|manage|keep|collect|start|finish|use|send|see|chop|reach|need|owe|settle)\b/,
  /\bgo reach\b/,
  /\be make sense\b/,
  /\bi suppose (?:dey|get|keep|pay|save|do|take)\b/,
  /\bi fit (?:afford|buy|spend|save|pay|do|get|take|clear|manage|reach|borrow|collect)\b/,
  // "my salary na 95k", "my expenses na 100k".
  /\bna\s+[₦n]?\d/,
  // "e go reach?", "e go work": "go" as the future marker after "e".
  /\be\s+go\s+[a-z]{2,}/,
];

/** Pidgin-leaning words that also turn up in English. Two different ones are needed. */
const WEAK: ReadonlyArray<readonly [string, RegExp]> = [
  ["na", /\bna\b/],
  ["dey", /\bdey\b/],
  ["dem", /\bdem\b/],
  ["sha", /\bsha\b/],
  ["sef", /\bsef\b/],
  ["o", /\bo[.!?]*$/],
  ["i fit", /\bi\s+fit\s+(?!in\b|into\b|the\b|a\b)[a-z]{2,}/],
  ["small small", /\bsmall\s+small\b/],
  ["don", /\bdon\b(?!')/],
  ["for month", /\bfor month\b(?!s|\s+end)/],
];

function normalise(message: string): string {
  return ` ${String(message ?? "")
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    // "don't" → "do not", "can't" → "can not", "won't" → "wo not": none of them is Pidgin.
    .replace(/\b([a-z]+)n't\b/g, "$1 not")
    .replace(/\s+/g, " ")
    .trim()} `.replace(/^ /, "").replace(/ $/, "");
}

export function looksLikePidgin(message: string): boolean {
  const text = normalise(message);
  if (!text) return false;
  if (STRONG.some((re) => re.test(text))) return true;
  const weak = new Set(WEAK.filter(([, re]) => re.test(text)).map(([name]) => name));
  return weak.size >= 2;
}

export const PIDGIN_TURN_INSTRUCTION = `## REPLY IN NIGERIAN PIDGIN
The customer wrote this message in Nigerian Pidgin. Write your whole reply in simple, respectful Nigerian Pidgin. Keep every figure exactly as given, written as figures with ₦.`;

export const ENGLISH_TURN_INSTRUCTION = `## REPLY IN ENGLISH
The customer's latest message is in English. Write your whole reply in English, even if earlier messages or replies in this conversation were in Pidgin, and even if a word in the message looks like Pidgin. Never switch to Pidgin unless you are told the customer wrote in Pidgin.`;

/**
 * The language instruction for this turn. Always one or the other: leaving it to the model let it
 * switch to Pidgin on its own whenever a word looked Pidgin, which customers who never spoke it noticed.
 */
export function languageInstruction(message: string, _earlierCustomerMessages: readonly string[] = []): string {
  return looksLikePidgin(message) ? PIDGIN_TURN_INSTRUCTION : ENGLISH_TURN_INSTRUCTION;
}

/** The language of this reply, decided by the customer's latest message alone. */
export function replyLanguageFor(message: string, _earlierCustomerMessages: readonly string[] = []): "pidgin" | "english" {
  return looksLikePidgin(message) ? "pidgin" : "english";
}
