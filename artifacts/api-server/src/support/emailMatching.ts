import { normaliseTicketReference } from "./reference";

export function findTicketReference(text: string): string | null {
  const match = String(text ?? "").match(/\bPP-\d{4,10}\b/i);
  if (!match) return null;
  return normaliseTicketReference(match[0]);
}

export function cleanSubject(subject: string): string {
  return String(subject ?? "")
    .replace(/^(\s*(re|fw|fwd|aw|antwort)\s*:\s*)+/i, "")
    .trim();
}
