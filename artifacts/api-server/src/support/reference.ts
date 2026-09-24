import crypto from "crypto";

const REFERENCE_DIGITS = 6;

export function generateTicketReference(): string {
  const max = 10 ** REFERENCE_DIGITS;
  const value = crypto.randomInt(0, max);
  return `PP-${String(value).padStart(REFERENCE_DIGITS, "0")}`;
}

export function normaliseTicketReference(input: string): string | null {
  const trimmed = String(input ?? "").trim().toUpperCase();
  if (!trimmed) return null;
  const withPrefix = trimmed.startsWith("PP-") ? trimmed : `PP-${trimmed}`;
  return /^PP-\d{4,10}$/.test(withPrefix) ? withPrefix : null;
}
