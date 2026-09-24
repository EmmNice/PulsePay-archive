interface CardActivityRow {
  providerName?: string | null;
  providerTransactionId?: string | null;
  providerReference?: string | null;
  providerEventType?: string | null;
  providerRef?: string | null;
  providerCategory?: string | null;
  description?: string | null;
}

const FUNDING_DESCRIPTIONS = [
  /^\(?\s*funding\s*\)?$/i,
  /^fund(?:ing)?\b.*card\b/i,
  /^fund\s+from\s+(?:wallet\b|₦|ngn\b|\$|usd\b)/i,
  /^card\s+fund(?:ing|ed)\b/i,
  /^card\s+top[ -]?up$/i,
] as const;

const WITHDRAWAL_DESCRIPTIONS = [
  /^withdraw(?:al)?\b.*wallet\b/i,
  /^wallet\s+withdrawal$/i,
  /^\(?\s*withdraw\s*\)?$/i,
  /^card\s+withdraw(?:al)?\b/i,
] as const;

const REFUND_CATEGORIES = new Set(["CARD_REFUND", "REFUND"]);

const REFUND_DESCRIPTIONS = [
  /^refund\s+of\s+tx\s+#\d+\s+to\s+card:/i,
  /^refund\b/i,
] as const;

function matchesAny(value: string | null | undefined, patterns: readonly RegExp[]): boolean {
  const candidate = value?.trim();
  return Boolean(candidate && patterns.some((pattern) => pattern.test(candidate)));
}

export function isCardFundingActivity(row: CardActivityRow): boolean {
  return (
    row.providerEventType?.trim().toUpperCase() === "FUNDING" ||
    row.providerCategory?.trim().toUpperCase() === "FUNDING" ||
    matchesAny(row.description, FUNDING_DESCRIPTIONS)
  );
}

export function isCardRefundActivity(row: CardActivityRow): boolean {
  const category = row.providerCategory?.trim().toUpperCase();
  if (category && REFUND_CATEGORIES.has(category)) return true;
  return matchesAny(row.description, REFUND_DESCRIPTIONS);
}

export function customerCardOperationLabel(row: CardActivityRow): string | null {
  if (isCardRefundActivity(row)) return "Refund to card";

  if (isCardFundingActivity(row)) return "Card Top-Up";

  if (
    row.providerEventType?.trim().toUpperCase() === "WITHDRAW" ||
    row.providerCategory?.trim().toUpperCase() === "WITHDRAW" ||
    matchesAny(row.description, WITHDRAWAL_DESCRIPTIONS)
  ) {
    return "Wallet Withdrawal";
  }

  return null;
}

function exactFundingIdentityKeys(row: CardActivityRow): string[] {
  if (!isCardFundingActivity(row)) return [];

  const provider = row.providerName?.trim().toLowerCase();
  const transactionId = row.providerTransactionId?.trim();

  return provider && transactionId ? [`${provider}:transaction:${transactionId}`] : [];
}

export function collapseExactFundingDuplicates<T extends CardActivityRow>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const collapsed: T[] = [];

  for (const row of rows) {
    const identities = exactFundingIdentityKeys(row);
    if (identities.some((identity) => seen.has(identity))) continue;

    collapsed.push(row);
    for (const identity of identities) seen.add(identity);
  }

  return collapsed;
}
