/**
 * Deterministic cleanup of Fin's replies.
 *
 * ## Why this exists rather than more prompt text
 *
 * Two habits survived three rounds of increasingly explicit instruction, verified
 * against the deployed assistant:
 *
 *   1. Closing with "Is there anything else about your account I can help with?"
 *      even with `NEVER END WITH AN OFFER OF FURTHER HELP` in capitals in the
 *      prompt.
 *   2. Self-correcting mid-reply — "Let me be precise —" followed by a second
 *      attempt at the same figures.
 *
 * A third joined them. `## FORMATTING` has said "no emoji" since the voice standard
 * was written, and asked "ok", the deployed assistant replied with a single thumbs-up
 * and nothing else. A pictograph from a financial assistant is precisely the generic-
 * chatbot register the product is not meant to have, and the formatting note is the
 * LAST section of the prompt — the one a model short of attention drops first.
 *
 * A prompt is a request. For a rule that must hold every time, code is the only
 * thing that holds it. So the trailing offer and any emoji are REMOVED here,
 * deterministically, and the reply is measured for the habits that cannot be safely
 * rewritten.
 *
 * ## What this deliberately does NOT do
 *
 * It never edits a figure, a status, or anything about the money. Only trailing
 * conversational filler is removed, and only when the sentence carries no
 * information — a sentence containing a number or a currency symbol is left alone
 * even if it looks like an offer, because losing a figure to a regex is far worse
 * than shipping one stray pleasantry.
 */

import { TRAILING_OFFER_PATTERN, BANNED_SELF_CORRECTION } from "./prompts/finVoice.js";

/** Sentence-ish split that keeps markdown bullets intact. */
function splitTrailingSentence(text: string): { head: string; tail: string } | null {
  const trimmed = text.trimEnd();
  // Only consider the final sentence, and only if there is something before it.
  const match = trimmed.match(/(^[\s\S]*?)([^.!?\n]+[.!?]?)$/);
  if (!match) return null;
  const [, head, tail] = match;
  if (!head.trim()) return null;
  return { head: head.trimEnd(), tail: tail.trim() };
}

/**
 * Remove a trailing offer of further help.
 *
 * Applied at most once: if a reply somehow ends with two of them, one stray line is
 * an acceptable outcome and repeatedly chopping the end of a reply is not.
 */
export function stripTrailingOffer(reply: string): { text: string; stripped: boolean } {
  const parts = splitTrailingSentence(reply);
  if (!parts) return { text: reply, stripped: false };

  const { head, tail } = parts;

  // Never remove a sentence that carries information. A figure, an amount, or a
  // reference is content, whatever else the sentence looks like.
  if (/[₦$]|\d/.test(tail)) return { text: reply, stripped: false };

  const looksLikeOffer =
    TRAILING_OFFER_PATTERN.test(tail) ||
    /^(?:anything|is there anything|let me know|would you like|do you want|shall i|feel free)/i.test(tail) ||
    /\b(?:can|may) i (?:help|assist)\b/i.test(tail);

  if (!looksLikeOffer) return { text: reply, stripped: false };

  return { text: head, stripped: true };
}

/**
 * Everything pictographic, plus the joiners and selectors that compose them.
 *
 * `Extended_Pictographic` is the property that actually covers emoji, including the
 * ones outside the obvious blocks — ⚠, ✂, ☎ and the rest of the legacy dingbats that
 * render in colour on a phone. Deliberately narrower than "symbols": the arrow in
 * "Services → Support" and the middot in a history preview are punctuation Fin is
 * meant to use, and neither is Extended_Pictographic.
 */
const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{FE0E}\u{200D}\u{20E3}]|[\u{1F3FB}-\u{1F3FF}]/gu;

/**
 * What Fin says when removing the emoji leaves nothing.
 *
 * Only reachable when the entire reply was pictographic — which is exactly the case
 * observed: "ok" answered with a lone thumbs-up. Two words, because that is what the
 * voice standard asks for on an acknowledgement, and because returning an empty string
 * would render as a blank bubble the customer cannot interpret.
 *
 * Not a fabrication: it states nothing about the customer's money, and the turn it
 * replaces conveyed no information either.
 */
const BARE_ACKNOWLEDGEMENT = "Understood.";

/** Remove every emoji, and supply a plain acknowledgement if that empties the reply. */
export function stripEmoji(reply: string): { text: string; stripped: boolean } {
  if (!EMOJI.test(reply)) return { text: reply, stripped: false };
  // Collapse the whitespace the removal leaves behind, e.g. "Done ✅ — all set".
  const cleaned = reply
    .replace(EMOJI, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "")
    .trim();
  return { text: cleaned || BARE_ACKNOWLEDGEMENT, stripped: true };
}

/** Habits worth recording when they survive the prompt. */
export interface PolishReport {
  strippedTrailingOffer: boolean;
  strippedEmoji: boolean;
  selfCorrected: boolean;
  bulletCount: number;
}

/**
 * Clean the reply and report what it was doing.
 *
 * Self-correction is measured, not repaired: the fix for "let me be precise" is to
 * stop asking the model to derive figures it was never given — which is why the
 * context now carries per-period category breakdowns — and silently deleting half a
 * reply would risk removing the corrected figure and leaving the wrong one.
 */
export function polishFinReply(reply: string): { text: string; report: PolishReport } {
  const lower = reply.toLowerCase();
  /*
   * Emoji first. A reply ending "...anything else? 🙂" would otherwise leave the
   * emoji as the final "sentence", and the trailing-offer matcher would not
   * recognise the offer in front of it.
   */
  const withoutEmoji = stripEmoji(reply);
  const { text, stripped } = stripTrailingOffer(withoutEmoji.text);

  return {
    text: text.trimEnd() || BARE_ACKNOWLEDGEMENT,
    report: {
      strippedTrailingOffer: stripped,
      strippedEmoji: withoutEmoji.stripped,
      selfCorrected: BANNED_SELF_CORRECTION.some((p) => lower.includes(p)),
      bulletCount: (reply.match(/^\s*-\s/gm) ?? []).length,
    },
  };
}
