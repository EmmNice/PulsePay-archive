/**
 * Stops PulsePay's assistants from describing themselves as another company's product.
 *
 * Bedrock models can ignore the system prompt and give their stock self-introduction ("I'm an AI
 * system built by ... Amazon"). A sentence is removed when it is about the assistant (I, I'm, me,
 * my) and says it was built, trained or powered by an AI vendor, credits a team at one, says it is
 * one, or calls itself a language model. A vendor name alone is fine ("You spent ₦12,000 at Amazon").
 * If nothing useful is left, the reply becomes Fin's standard introduction.
 */

const VENDOR_NAMES =
  "amazon|aws|bedrock|nova|titan|anthropic|claude|openai|chat\\s?gpt|gpt(?:-?\\d[\\w.]*)?|google|gemini|deepmind|meta|llama|mistral|cohere|microsoft|copilot";

/**
 * Words allowed between "I'm" / "I was" and the origin verb. A closed list, so "I'm showing that
 * you made a purchase at Amazon" is not read as a claim about the assistant.
 */
const SELF_DESCRIPTION =
  "(?:(?:an?|the|just|only|simply|originally|actually|ai|artificial|intelligence|system|assistant|model|chatbot|bot|virtual|digital|language|large|program|computer|that|who|which|was|been|being|is)\\s+)*";

const ORIGIN_VERB =
  "(?:built|created|made|trained|developed|powered|designed|engineered|produced|programmed|invented|provided)";

/** "I'm an AI system built by … Amazon", "I was trained by Google", "I'm powered by Claude". */
const SELF_ORIGIN = new RegExp(
  `\\b(?:i\\s+was|i'?m|i\\s+am|i'?ve\\s+been|i\\s+have\\s+been)\\s+${SELF_DESCRIPTION}${ORIGIN_VERB}\\s+(?:\\w+\\s+){0,2}?(?:by|at|on|from|with)\\s+(?:[\\w-]+\\s+){0,5}?(?:${VENDOR_NAMES})\\b`,
  "i",
);

/** "a team of inventors at Amazon", "engineers at Anthropic", said by the assistant about itself. */
const MAKERS_AT_VENDOR = new RegExp(
  `\\b(?:inventors|engineers|researchers|scientists|developers|team)\\s+(?:\\w+\\s+){0,2}?at\\s+(?:${VENDOR_NAMES})\\b`,
  "i",
);

/** "I'm Claude", "I am Amazon Nova", "I am an OpenAI model". */
const SELF_IS_VENDOR = new RegExp(`\\bi(?:'?m|\\s+am)\\s+(?:an?\\s+)?(?:${VENDOR_NAMES})\\b`, "i");

const SELF = /\b(?:i|i'm|im|i am|i was|me|my|myself)\b/i;

const LANGUAGE_MODEL = /\b(?:large\s+)?language\s+model\b|\bLLM\b/i;

export const ASSISTANT_INTRODUCTION =
  "I'm Fin, PulsePay's financial assistant. Ask me about your balance, spending, transfers, cards or Vaults.";

/** The leftover after removal must say something; a stub like "Here to help." does not count. */
const MIN_USEFUL_REMAINDER = 25;

export function isIdentityLeak(sentence: string): boolean {
  const s = sentence.replace(/[’‘]/g, "'");
  if (!SELF.test(s)) return false;
  return (
    LANGUAGE_MODEL.test(s) ||
    SELF_ORIGIN.test(s) ||
    SELF_IS_VENDOR.test(s) ||
    MAKERS_AT_VENDOR.test(s)
  );
}

function splitSentences(text: string): string[] {
  return text.match(/[^.!?\n]+(?:[.!?]+|\n+|$)/g) ?? [text];
}

export function guardAssistantIdentity(
  reply: string,
  introduction: string = ASSISTANT_INTRODUCTION,
): { text: string; replaced: boolean } {
  const sentences = splitSentences(reply);
  const kept = sentences.filter((s) => !isIdentityLeak(s));
  if (kept.length === sentences.length) return { text: reply, replaced: false };

  const remainder = kept.join("").replace(/[ \t]{2,}/g, " ").trim();
  if (remainder.length < MIN_USEFUL_REMAINDER) return { text: introduction, replaced: true };
  return { text: remainder, replaced: true };
}
