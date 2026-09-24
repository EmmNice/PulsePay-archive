import { TRAILING_OFFER_PATTERN, BANNED_SELF_CORRECTION } from "./prompts/finVoice.js";

function splitTrailingSentence(text: string): { head: string; tail: string } | null {
  const trimmed = text.trimEnd();
  const match = trimmed.match(/(^[\s\S]*?)([^.!?\n]+[.!?]?)$/);
  if (!match) return null;
  const [, head, tail] = match;
  if (!head.trim()) return null;
  return { head: head.trimEnd(), tail: tail.trim() };
}

export function stripTrailingOffer(reply: string): { text: string; stripped: boolean } {
  const parts = splitTrailingSentence(reply);
  if (!parts) return { text: reply, stripped: false };

  const { head, tail } = parts;

  if (/[₦$]|\d/.test(tail)) return { text: reply, stripped: false };

  const looksLikeOffer =
    TRAILING_OFFER_PATTERN.test(tail) ||
    /^(?:anything|is there anything|let me know|would you like|do you want|shall i|feel free)/i.test(tail) ||
    /\b(?:can|may) i (?:help|assist)\b/i.test(tail);

  if (!looksLikeOffer) return { text: reply, stripped: false };

  return { text: head, stripped: true };
}

const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{FE0E}\u{200D}\u{20E3}]|[\u{1F3FB}-\u{1F3FF}]/gu;

const BARE_ACKNOWLEDGEMENT = "Understood.";

export function stripEmoji(reply: string): { text: string; stripped: boolean } {
  if (!EMOJI.test(reply)) return { text: reply, stripped: false };
  const cleaned = reply
    .replace(EMOJI, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "")
    .trim();
  return { text: cleaned || BARE_ACKNOWLEDGEMENT, stripped: true };
}

export function stripMarkup(reply: string): { text: string; stripped: boolean } {
  const before = reply;

  let text = reply
    .replace(/\*/g, "")
    .replace(/`/g, "")
    .replace(/["\u201C\u201D]/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^[ \t]*[-+•·][ \t]+/gm, "")
    .replace(/^[ \t]*\d{1,2}[.)][ \t]+/gm, "")
    .replace(/<\/?[A-Za-z][^>]{0,40}>/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "");

  text = text.trim();
  return { text, stripped: text !== before.trim() };
}

export interface PolishReport {
  strippedTrailingOffer: boolean;
  strippedEmoji: boolean;
  strippedMarkup: boolean;
  selfCorrected: boolean;
  bulletCount: number;
}

export function polishFinReply(reply: string): { text: string; report: PolishReport } {
  const lower = reply.toLowerCase();
  const withoutEmoji = stripEmoji(reply);
  const withoutMarkup = stripMarkup(withoutEmoji.text);
  const { text, stripped } = stripTrailingOffer(withoutMarkup.text);

  return {
    text: text.trimEnd() || BARE_ACKNOWLEDGEMENT,
    report: {
      strippedTrailingOffer: stripped,
      strippedEmoji: withoutEmoji.stripped,
      strippedMarkup: withoutMarkup.stripped,
      selfCorrected: BANNED_SELF_CORRECTION.some((p) => lower.includes(p)),
      bulletCount: (reply.match(/^[ \t]*[-+•*]\s/gm) ?? []).length,
    },
  };
}
