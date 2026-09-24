const PERSON =
  "(?:human(?:\\s+(?:being|agent|support))?|real\\s+(?:human|person|people|agent)|person|persons|people|agent|agents|someone|somebody|somebody\\s+real|representative|rep|advisor|adviser|consultant|operator|staff|customer\\s+(?:care|service)(?:\\s+(?:agent|rep|representative))?|live\\s+(?:agent|person|support)" +
  "|supervisor|manager|superior|team\\s+lead)";

const REACH =
  "(?:talk|speak|chat|connect|transfer|refer|forward|escalate|complain)\\w*" +
  "(?:\\s+(?:to|with|me\\s+to|us\\s+to|it\\s+to))?" +
  "(?:\\s+(?:a|an|the|any|some|your|ur|real|actual|live|proper))*\\s+";

const WANT =
  "(?:i\\s+)?(?:need|want|require|prefer|demand|wan|dey\\s+want)\\w*" +
  "(?:\\s+(?:to|for))?" +
  "(?:\\s+(?:a|an|the|any|some|real|actual|live|human))*\\s+";

const GET_ME = "(?:get|give|put|bring|find|call)\\s+(?:me|us)?\\s*(?:through\\s+)?(?:to\\s+)?(?:a|an|the|any|some|real|actual|live)?\\s*";

const STANDALONE = [
  /\blive\s+agent\b/,
  /\bhuman\s+agent\b/,
  /\breal\s+(?:human|person|agent)\b/,
  /\bcustomer\s+(?:care|service)\s+(?:agent|rep|representative|line)\b/,
  /\bhuman\s+support\b/,
  /\bagent\s+please\b/,
  /\bmake\s+i\s+(?:talk|speak)\b/,
  /\babeg\b[^.?!]{0,40}\b(?:person|human|agent|somebody|someone)\b/,
];

const REQUEST_PATTERNS = [
  new RegExp(`\\b${REACH}${PERSON}\\b`),
  new RegExp(`\\b${WANT}${PERSON}\\b`),
  new RegExp(`\\b${GET_ME}${PERSON}\\b`),
];

const ABOUT_THE_ASSISTANT = [
  /\b(?:are|r)\s+(?:you|u)\b/,
  /\b(?:you|u)(?:'re|\s+are)\s+(?:a\s+)?(?:robot|bot|human|ai|machine|computer)\b/,
  /\bam\s+i\s+(?:talking|speaking|chatting)\b/,
  /\bis\s+th(?:is|at)\s+(?:a\s+)?(?:robot|bot|human|real\s+person|ai|machine)\b/,
  /\bwho\s+am\s+i\s+(?:talking|speaking|chatting)\b/,
  /\bdo(?:es)?\s+(?:a\s+)?human\s+(?:review|check|read|see|verify|approve)\b/,
  /\bwill\s+(?:a\s+)?human\s+(?:review|check|read|see|verify|approve)\b/,
];

export function wantsHuman(message: string): boolean {
  const text = String(message ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return false;
  if (ABOUT_THE_ASSISTANT.some((re) => re.test(text))) return false;

  return (
    STANDALONE.some((re) => re.test(text)) || REQUEST_PATTERNS.some((re) => re.test(text))
  );
}
