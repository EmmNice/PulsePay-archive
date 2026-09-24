import { prepareForModel } from "./redact.js";
import type { AIMessage } from "./types/dtos.js";

export const SUPPORT_HISTORY_TURNS = 12;

export interface IncomingTurn {
  role?: string | null;
  text?: string | null;
}

export function conversationFor(params: {
  history?: IncomingTurn[] | null;
  message: string;
}): AIMessage[] {
  const replayed: AIMessage[] = (params.history ?? [])
    .map((turn) => ({
      role: turn?.role === "assistant" ? ("assistant" as const) : ("user" as const),
      text: prepareForModel(String(turn?.text ?? "")).text.trim(),
    }))
    .filter((turn) => turn.text.length > 0)
    .slice(-SUPPORT_HISTORY_TURNS);

  const out: AIMessage[] = [];
  for (const turn of [...replayed, { role: "user" as const, text: params.message }]) {
    const previous = out[out.length - 1];
    if (previous && previous.role === turn.role) {
      previous.text = `${previous.text}\n\n${turn.text}`;
      continue;
    }
    if (out.length === 0 && turn.role === "assistant") continue;
    out.push({ ...turn });
  }

  return out;
}
