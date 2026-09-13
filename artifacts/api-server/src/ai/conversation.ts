/**
 * Turning a client-supplied chat history into a message list a provider will accept.
 *
 * ## Why this is not just `[...history, newMessage]`
 *
 * Bedrock Converse requires the turns to ALTERNATE and to begin with `user`; it answers a
 * ValidationException otherwise. Neither adapter normalises this (`BedrockAdapter.generateText`
 * maps roles one-for-one, and so does Gemini), so an odd history would not degrade the reply — it
 * would fail the request, and the customer would get the "temporarily unavailable" sentence for
 * every message until they cleared the thread.
 *
 * A support thread reaches that state easily and through no fault of the customer's:
 *   - a send that failed leaves their turn in the client's list with no assistant turn after it,
 *     so the next request carries two `user` turns in a row;
 *   - the client strips its welcome line and the inline handoff card before sending, which can put
 *     two assistant turns next to each other;
 *   - a thread that begins with an assistant turn breaks the "must start with user" rule outright.
 *
 * So the history is repaired here rather than trusted. Consecutive same-role turns are MERGED
 * rather than dropped, because dropping one would silently lose something the customer said — the
 * exact failure this module exists to fix.
 */
import { prepareForModel } from "./redact.js";
import type { AIMessage } from "./types/dtos.js";

/**
 * How many prior turns to replay.
 *
 * Matches Fin's `MODEL_HISTORY_TURNS`. Enough for a customer to describe a problem across several
 * messages and be understood, bounded because the support system prompt already carries the
 * curated knowledge-base answers.
 */
export const SUPPORT_HISTORY_TURNS = 12;

/** A turn as it arrives from a client: unvalidated, possibly with an unknown role. */
export interface IncomingTurn {
  role?: string | null;
  text?: string | null;
}

/**
 * The conversation to send, oldest first, ending with the customer's new message.
 *
 * Every turn is redacted individually, on the way in: the history is client-supplied, so it is
 * exactly as untrusted as the new message and gets the same treatment.
 */
export function conversationFor(params: {
  history?: IncomingTurn[] | null;
  /** Already redacted by the caller, which also wants the redaction list for its own logging. */
  message: string;
}): AIMessage[] {
  const replayed: AIMessage[] = (params.history ?? [])
    .map((turn) => ({
      // Anything that is not explicitly the assistant is treated as the customer. An unknown role
      // attributed to the assistant would let a client put words in our mouth.
      role: turn?.role === "assistant" ? ("assistant" as const) : ("user" as const),
      text: prepareForModel(String(turn?.text ?? "")).text.trim(),
    }))
    // An empty turn is not a turn. Converse rejects empty content blocks, and the client's handoff
    // card has no text of its own.
    .filter((turn) => turn.text.length > 0)
    .slice(-SUPPORT_HISTORY_TURNS);

  const out: AIMessage[] = [];
  for (const turn of [...replayed, { role: "user" as const, text: params.message }]) {
    const previous = out[out.length - 1];
    if (previous && previous.role === turn.role) {
      // Merged, not dropped. Two things the customer typed in a row are still two things they said.
      previous.text = `${previous.text}\n\n${turn.text}`;
      continue;
    }
    // Converse requires the first turn to be the user's. A history that opens with an assistant
    // turn is a client artefact, not something the customer needs the model to see.
    if (out.length === 0 && turn.role === "assistant") continue;
    out.push({ ...turn });
  }

  return out;
}
