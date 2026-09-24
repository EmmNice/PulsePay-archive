export const MEMORY_KINDS = {
  monthly_income: {
    label: "Monthly income",
    kind: "amount" as const,
  },
  priority: {
    label: "What you are working towards",
    kind: "text" as const,
  },
} as const;

export type MemoryKind = keyof typeof MEMORY_KINDS;

export const MAX_TEXT_LENGTH = 160;

export interface MemoryEntry {
  kind: MemoryKind;
  label: string;
  value: string | number;
  updatedAt: string;
}

export class MemoryInputError extends Error {}

export function isMemoryKind(value: string): value is MemoryKind {
  return Object.prototype.hasOwnProperty.call(MEMORY_KINDS, value);
}

export function sanitiseMemoryText(raw: string): string {
  let value = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[*`<>#|\\]/g, "")
    .replace(/\d{7,}/g, "")
    .replace(/\S+@\S+/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (value.length > MAX_TEXT_LENGTH) value = `${value.slice(0, MAX_TEXT_LENGTH).trim()}…`;
  return value;
}

export function statedMonthlyIncome(entries: readonly MemoryEntry[]): number | null {
  const found = entries.find((e) => e.kind === "monthly_income");
  return found ? Number(found.value) || null : null;
}
