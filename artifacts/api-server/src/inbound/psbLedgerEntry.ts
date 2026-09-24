export function extractEntries(envelope: unknown): unknown[] | null {
  const env = envelope as Record<string, any> | null | undefined;
  if (!env || typeof env !== "object") return null;
  const candidates = [env.data?.message, env.data?.transactions, env.data, env.transactions, env.message];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return null;
}

export function isCreditEntry(entry: unknown): boolean {
  const e = entry as Record<string, any> | null;
  if (!e || typeof e !== "object") return false;
  const markers = [e.transactionType, e.type, e.drCr, e.debitCreditIndicator, e.direction]
    .filter((v) => typeof v === "string")
    .map((v) => v.toUpperCase());
  if (markers.some((v) => v === "D" || v === "DR" || v.includes("DEBIT"))) return false;
  if (markers.some((v) => v === "C" || v === "CR" || v.includes("CREDIT"))) return true;
  return false;
}

export function entryReference(entry: unknown): string | null {
  const e = entry as Record<string, any> | null;
  if (!e || typeof e !== "object") return null;
  for (const key of [
    "nipsessionid",
    "nipSessionId",
    "sessionId",
    "sessionID",
    "externalreference",
    "externalReference",
    "transactionref",
    "transactionRef",
    "reference",
  ]) {
    const v = e[key];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

export function entryAmount(entry: unknown): number | null {
  const e = entry as Record<string, any> | null;
  if (!e || typeof e !== "object") return null;
  for (const key of ["amount", "transactionAmount", "amountPaid", "credit"]) {
    const n = Number(e[key]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}
