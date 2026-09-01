/**
 * "I want to speak to a human" — detected here, on the device, before the model is asked.
 *
 * ## Why this is not left to the model
 *
 * Escalation used to depend entirely on the assistant choosing to append `[HANDOVER]`. When
 * it did not — and for a plain request for a person it usually did not, because the request
 * looks like a question it can answer — the customer got a reply listing support channels and
 * no human was ever told. The one thing a person asking for a person must not get is a
 * confident answer about how to ask for a person.
 *
 * Deciding it here has three consequences worth stating:
 *
 *  1. It is instant. No round trip, no model latency, no spend. The form opens as the message
 *     is sent, which is the correct response time for "I need a person".
 *  2. It is deterministic. The same sentence always escalates. A model that escalates four
 *     times out of five is worse than one that never does, because nobody can describe the
 *     behaviour to a customer.
 *  3. It cannot be talked out of it. This runs before any model sees the text.
 *
 * The model's own `[HANDOVER]` still exists and still creates a support case, for what it is
 * genuinely better at spotting: fraud, distress, a dispute. Those deserve a durable record.
 * This path is for the explicit request, and it produces a queue entry instead — so the
 * customer gets exactly one reference for one action, never two for the same one.
 *
 * ## Precision over recall, deliberately
 *
 * A false positive is worse than a false negative here. Missing a request costs one more
 * message ("let me talk to someone"). Firing wrongly interrupts an answered question with a
 * form asking for an account number, which reads as the assistant refusing to help.
 *
 * So a bare mention of "human" never triggers. "Are you a human?" and "am I talking to a
 * robot?" are among the most common things said to any assistant, and none of them is a
 * request for one.
 */

/** Words a customer uses for "a member of staff". */
const PERSON =
  "(?:human(?:\\s+(?:being|agent|support))?|real\\s+(?:human|person|people|agent)|person|persons|people|agent|agents|someone|somebody|somebody\\s+real|representative|rep|advisor|adviser|consultant|operator|staff|customer\\s+(?:care|service)(?:\\s+(?:agent|rep|representative))?|live\\s+(?:agent|person|support)" +
  // "Let me speak to your manager" is how an escalation is usually phrased once somebody
  // has decided the person in front of them is not going to help. It is a request for a
  // human by definition, and omitting it would drop one of the clearest signals there is.
  "|supervisor|manager|superior|team\\s+lead)";

/**
 * Verbs that make it a request rather than a remark, with the connecting words a person
 * actually types. `\\w+\\s+` tolerates one intervening word — "speak to a real agent",
 * "talk to your supervisor" — without opening the window so wide that unrelated text matches.
 */
const REACH =
  "(?:talk|speak|chat|connect|transfer|refer|forward|escalate|complain)\\w*" +
  "(?:\\s+(?:to|with|me\\s+to|us\\s+to|it\\s+to))?" +
  "(?:\\s+(?:a|an|the|any|some|your|ur|real|actual|live|proper))*\\s+";

/** "I need a person", "get me someone", "can I have an agent". */
const WANT =
  "(?:i\\s+)?(?:need|want|require|prefer|demand|wan|dey\\s+want)\\w*" +
  "(?:\\s+(?:to|for))?" +
  "(?:\\s+(?:a|an|the|any|some|real|actual|live|human))*\\s+";

const GET_ME = "(?:get|give|put|bring|find|call)\\s+(?:me|us)?\\s*(?:through\\s+)?(?:to\\s+)?(?:a|an|the|any|some|real|actual|live)?\\s*";

/**
 * Phrases that are unambiguous on their own — no verb needed. Each of these is only ever
 * said by somebody asking to be put through.
 */
const STANDALONE = [
  /\blive\s+agent\b/,
  /\bhuman\s+agent\b/,
  /\breal\s+(?:human|person|agent)\b/,
  /\bcustomer\s+(?:care|service)\s+(?:agent|rep|representative|line)\b/,
  /\bhuman\s+support\b/,
  /\bagent\s+please\b/,
  // Pidgin: "make I talk to person", "abeg I wan talk to somebody".
  /\bmake\s+i\s+(?:talk|speak)\b/,
  /\babeg\b[^.?!]{0,40}\b(?:person|human|agent|somebody|someone)\b/,
];

const REQUEST_PATTERNS = [
  new RegExp(`\\b${REACH}${PERSON}\\b`),
  new RegExp(`\\b${WANT}${PERSON}\\b`),
  new RegExp(`\\b${GET_ME}${PERSON}\\b`),
];

/**
 * Questions ABOUT the assistant, which must never be mistaken for requests.
 *
 * "Am I talking to a human?" matches the request pattern above almost exactly — the verb and
 * the noun are both there — and is not a request at all. This is checked first and wins.
 *
 * The asymmetry is intentional: a customer who wants a person and gets caught by this guard
 * needs only to rephrase, and every natural rephrasing ("can I talk to a human", "I want a
 * human") sits outside it.
 */
const ABOUT_THE_ASSISTANT = [
  /\b(?:are|r)\s+(?:you|u)\b/,
  /\b(?:you|u)(?:'re|\s+are)\s+(?:a\s+)?(?:robot|bot|human|ai|machine|computer)\b/,
  /\bam\s+i\s+(?:talking|speaking|chatting)\b/,
  /\bis\s+th(?:is|at)\s+(?:a\s+)?(?:robot|bot|human|real\s+person|ai|machine)\b/,
  /\bwho\s+am\s+i\s+(?:talking|speaking|chatting)\b/,
  /\bdo(?:es)?\s+(?:a\s+)?human\s+(?:review|check|read|see|verify|approve)\b/,
  /\bwill\s+(?:a\s+)?human\s+(?:review|check|read|see|verify|approve)\b/,
];

/**
 * True when the message is an explicit request to be connected to a member of staff.
 *
 * Deliberately not exported as a regex: the guard has to run before the patterns, and a
 * caller given the patterns alone would apply them without it.
 */
export function wantsHuman(message: string): boolean {
  const text = String(message ?? "")
    .toLowerCase()
    // Collapse punctuation to spaces so "human?" and "human!!!" match, and normalise runs of
    // whitespace so the bounded gaps in the patterns above behave predictably.
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return false;
  if (ABOUT_THE_ASSISTANT.some((re) => re.test(text))) return false;

  return (
    STANDALONE.some((re) => re.test(text)) || REQUEST_PATTERNS.some((re) => re.test(text))
  );
}
