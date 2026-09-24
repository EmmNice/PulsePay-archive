export function exactProviderTransactionId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? String(value) : null;
  }
  if (typeof value === "bigint") return value.toString();
  return null;
}

export interface IssuerTransactionIdentity {
  providerTransactionId?: string | number | bigint | null;
  id?: unknown;
}

export function issuerLedgerTransactionId(entry: IssuerTransactionIdentity | null | undefined): string | null {
  if (!entry) return null;
  if (entry.providerTransactionId !== undefined) {
    return exactProviderTransactionId(entry.providerTransactionId);
  }
  return exactProviderTransactionId(entry.id);
}

export function matchesExactProviderTransactionId(
  entry: IssuerTransactionIdentity | null | undefined,
  exactProviderTransactionIdToMatch: string | null | undefined,
): boolean {
  const expected = exactProviderTransactionId(exactProviderTransactionIdToMatch);
  if (!expected) return false;
  const actual = issuerLedgerTransactionId(entry);
  return actual !== null && actual === expected;
}
