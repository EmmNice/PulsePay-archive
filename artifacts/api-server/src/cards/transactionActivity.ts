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

/**
 * A credit that is a REFUND onto the card, stated by the writer rather than guessed.
 *
 * `cards/cardRefund.ts` records `provider_category = 'CARD_REFUND'` on both of its observations
 * (the identified one and the settled-without-id one). It is the display-layer discriminator, and
 * it is deliberately NOT `provider_event_type`: that column stays `'FUNDING'` because it is the
 * webhook-channel and uniqueness discriminator — the partial identity index and the funding
 * webhook's dedupe are both keyed by it, and narrowing it for a refund would let the same issuer
 * credit be recorded twice.
 */
const REFUND_CATEGORIES = new Set(["CARD_REFUND", "REFUND"]);

/**
 * The refund descriptions, for rows written before the category was recorded.
 *
 * The first pattern is the canonical text `cardRefund` writes, and it is already load-bearing
 * structure elsewhere in this system rather than a display convenience: the funding identity
 * index and its backfill both key the compatibility arm on
 * `description LIKE 'Refund of tx #% to card:%'`. The second is the generic refund wording the
 * mobile statement has always recognised, kept so the two layers agree.
 */
const REFUND_DESCRIPTIONS = [
  /^refund\s+of\s+tx\s+#\d+\s+to\s+card:/i,
  /^refund\b/i,
] as const;

function matchesAny(value: string | null | undefined, patterns: readonly RegExp[]): boolean {
  const candidate = value?.trim();
  return Boolean(candidate && patterns.some((pattern) => pattern.test(candidate)));
}

/** A provider/category or known raw ledger description proves this is wallet-to-card funding. */
export function isCardFundingActivity(row: CardActivityRow): boolean {
  return (
    row.providerEventType?.trim().toUpperCase() === "FUNDING" ||
    row.providerCategory?.trim().toUpperCase() === "FUNDING" ||
    matchesAny(row.description, FUNDING_DESCRIPTIONS)
  );
}

/**
 * Is this credit a refund back onto the card, rather than a top-up the customer funded?
 *
 * Kept separate from `isCardFundingActivity` on purpose. A refund IS funding as far as the issuer,
 * the webhook channel and the duplicate-collapsing identity are concerned — it arrives through the
 * same `FUNDING` event type and must dedupe against the same issuer transaction id. What differs is
 * only what a customer is told it was.
 */
export function isCardRefundActivity(row: CardActivityRow): boolean {
  const category = row.providerCategory?.trim().toUpperCase();
  if (category && REFUND_CATEGORIES.has(category)) return true;
  return matchesAny(row.description, REFUND_DESCRIPTIONS);
}

/** Customer wording only. The raw description remains untouched on the returned ledger row. */
export function customerCardOperationLabel(row: CardActivityRow): string | null {
  /*
   * REFUND IS CHECKED FIRST, and the order is the fix.
   *
   * An administrator's refund of a card charge is written with `provider_event_type = 'FUNDING'`,
   * so a label derived from the type alone returned "Card Top-Up" before the description was ever
   * read — telling the customer that money they were given back was money they had paid in. The
   * type is right and must not change; it is the label that has to be more specific than the
   * channel the credit arrived on.
   */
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

  /*
   * Only a typed provider transaction id proves identity. providerReference is reconciliation
   * evidence, and legacy provider_ref has an unknowable namespace; neither may hide history.
   */
  return provider && transactionId ? [`${provider}:transaction:${transactionId}`] : [];
}

/**
 * Collapse customer-list duplicates only when the exact typed provider transaction identity has
 * already appeared. Input order is preserved, so the newest proven duplicate remains visible.
 * Every unverifiable legacy txn_/ref_ row is intentionally retained.
 */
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
