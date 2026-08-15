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
 * A prompt is a request. For a rule that must hold every time, code is the only
 * thing that holds it. So the trailing offer is REMOVED here, deterministically,
 * and the reply is measured for the habits that cannot be safely rewritten.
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

/** Habits worth recording when they survive the prompt. */
export interface PolishReport {
  strippedTrailingOffer: boolean;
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
  const { text, stripped } = stripTrailingOffer(reply);

  return {
    text: text.trimEnd(),
    report: {
      strippedTrailingOffer: stripped,
      selfCorrected: BANNED_SELF_CORRECTION.some((p) => lower.includes(p)),
      bulletCount: (reply.match(/^\s*-\s/gm) ?? []).length,
    },
  };
}
