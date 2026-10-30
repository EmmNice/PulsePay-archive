/**
 * Whether a message is written in Nigerian Pidgin, so Fin answers in kind.
 *
 * Two or more Pidgin markers, or one strong marker. "na" or "dey" alone appear in English
 * names and typos, so they only count alongside another.
 */
const STRONG = /\b(abeg|wetin|wahala|una|abi|sha|oya|shey|sef|dey\s+(?:go|come|try|do)|i\s+don|you\s+don|e\s+don|make\s+i|how\s+far|no\s+vex|wey|fit\s+spend|how\s+much\s+i\s+fit)\b/i;
const WEAK = /\b(na|dey|don|fit|go|wey|am|pikin|plenty|small\s+small|abi|o)\b/gi;

export function looksLikePidgin(message: string): boolean {
  const text = String(message ?? "");
  if (STRONG.test(text)) return true;
  return (text.match(WEAK) ?? []).length >= 3;
}

export const PIDGIN_TURN_INSTRUCTION = `## REPLY IN NIGERIAN PIDGIN
The customer wrote this message in Nigerian Pidgin. Write your whole reply in simple, respectful Nigerian Pidgin. Keep every figure exactly as given, written as figures with ₦.`;

export const ENGLISH_TURN_INSTRUCTION = `## REPLY IN ENGLISH
The customer's latest message is in English, even though earlier messages were in Pidgin. Write this reply in English.`;

/** The language instruction for this turn, if one is needed. */
export function languageInstruction(message: string, earlierCustomerMessages: readonly string[]): string | null {
  if (looksLikePidgin(message)) return PIDGIN_TURN_INSTRUCTION;
  if (earlierCustomerMessages.some(looksLikePidgin)) return ENGLISH_TURN_INSTRUCTION;
  return null;
}

export function replyLanguageFor(message: string, earlierCustomerMessages: readonly string[]): "pidgin" | "english" | null {
  if (looksLikePidgin(message)) return "pidgin";
  if (earlierCustomerMessages.some(looksLikePidgin)) return "english";
  return null;
}
