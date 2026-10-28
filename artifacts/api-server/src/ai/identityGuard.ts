/**
 * Stops PulsePay's assistants from describing themselves as somebody else's product.
 *
 * ## Why this exists
 *
 * Fin answered a customer's "How are you" with "I'm an AI system built by a team of inventors at
 * Amazon, here to assist you…". That sentence is the stock self-introduction of Amazon's own
 * Bedrock models, so the model serving Fin fell back on its trained identity and ignored the
 * system prompt, which already says never to name a model, vendor or provider. A prompt rule is
 * a request; this is the check that holds when the request is ignored.
 *
 * ## What counts
 *
 * A sentence is an identity leak when it talks about the assistant itself (I / I'm / me / my)
 * and does one of these:
 *   - says it was built, trained, made or powered by an AI vendor or model family;
 *   - credits "inventors", "engineers" or a "team" at such a vendor;
 *   - says it IS one ("I'm Claude");
 *   - calls itself a language model.
 *
 * A vendor name alone is not a leak. "You spent ₦12,000 at Amazon" and "your Google Play
 * subscription renewed" are ordinary answers about the customer's money and must survive, so the
 * sentence has to be about the assistant AND about its origin.
 *
 * Leaking sentences are removed. If nothing useful is left, the whole reply becomes Fin's
 * standard introduction.
 */

const VENDOR_NAMES =
  "amazon|aws|bedrock|nova|titan|anthropic|claude|openai|chat\\s?gpt|gpt(?:-?\\d[\\w.]*)?|google|gemini|deepmind|meta|llama|mistral|cohere|microsoft|copilot";

/**
 * Words allowed between "I'm" / "I was" and the origin verb. Deliberately a closed list: an
 * open gap would let "I'm showing that you made a purchase at Amazon" read as a claim about
 * the assistant.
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
