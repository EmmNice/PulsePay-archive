/**
 * The numbers a customer has recently bought data or airtime for.
 *
 * ## Why
 *
 * Buying data starts with typing eleven digits, every time — usually the same eleven digits, or
 * one of two or three numbers (your own line, your partner's, your mother's). Every Nigerian
 * fintech worth using offers those as one tap, and the reason is not decoration: a mistyped
 * digit sends someone else's data bundle to a stranger's phone, and it is not recoverable.
 *
 * ## Where the numbers come from
 *
 * There is no saved-beneficiary table for airtime and data, and adding one would be a schema
 * change, a settings screen and a deletion flow for something the transaction history already
 * knows. The purchase routes write the number into the transaction note:
 *
 *   `Airtime top-up (MTN) for 08012345678`
 *   `Data bundle (MTN 1GB · 30 days) for 08012345678`
 *
 * so recency comes free and correctly ordered from a list the screen can already fetch. It is
 * also self-cleaning: a number you stop using falls off the end instead of sitting in a
 * beneficiary list forever.
 *
 * ## Why the note is parsed rather than a column read
 *
 * Same reasoning as `receiptFields.ts`, which parses these same strings for the receipt: the
 * transactions table stores no structured detail for a purchase. The alternative is a migration
 * that backfills nothing, because the historical rows only have the note either way.
 */

/** The minimum a caller must give us. Matches the mobile `Transaction` shape. */
export interface NoteBearingTransaction {
  note?: string | null;
  createdAt?: string | null;
}

export interface RecentRecipient {
  /** Eleven digits, exactly as it will be sent. */
  phone: string;
  /** The network named in the note, if it named one. Display only — never trusted for pricing. */
  network: string | null;
}

/**
 * Notes we recognise. Anchored at the start so an unrelated transaction that happens to contain
 * "for 08012345678" — a transfer narration, say — cannot contribute a number to a list the
 * customer will tap to spend money.
 */
const RECOGNISED = /^(?:Airtime top-up|Data bundle)\s*\(([^)]*)\)\s*for\s*(\d{11})\b/i;

/**
 * The network is the FIRST word inside the brackets.
 *
 * Airtime writes `(MTN)`, data writes `(MTN 1GB · 30 days)`. Taking the first token gets both
 * without needing to know which route wrote the row.
 */
function networkFrom(bracket: string): string | null {
  const first = bracket.trim().split(/\s+/)[0];
  return first && /^[A-Za-z0-9]+$/.test(first) ? first.toUpperCase() : null;
}

/** How many to offer. Beyond a few, scanning chips is slower than typing the number. */
export const MAX_RECENT_RECIPIENTS = 4;

/**
 * Recently used numbers, most recent first, de-duplicated.
 *
 * `exclude` is for the customer's own number, which the screen offers separately as "My number"
 * — showing it twice wastes the row that a second real contact would have used.
 *
 * Order is taken from the order the caller supplies. `/api/transactions` returns newest first,
 * and re-sorting here on a nullable `createdAt` would risk putting an undated row at the top of
 * a list whose entire value is recency.
 */
export function recentRecipients(
  transactions: readonly NoteBearingTransaction[] | undefined,
  options: { exclude?: string | null; limit?: number } = {},
): RecentRecipient[] {
  const limit = options.limit ?? MAX_RECENT_RECIPIENTS;
  const excluded = (options.exclude ?? '').replace(/\D/g, '');

  const seen = new Set<string>();
  const out: RecentRecipient[] = [];

  for (const tx of transactions ?? []) {
    if (out.length >= limit) break;
    const match = RECOGNISED.exec((tx.note ?? '').trim());
    if (!match) continue;

    const phone = match[2]!;
    if (phone === excluded) continue;
    // First occurrence wins, so the network shown is the one from the most recent purchase.
    if (seen.has(phone)) continue;

    seen.add(phone);
    out.push({ phone, network: networkFrom(match[1] ?? '') });
  }

  return out;
}

/** `08012345678` → `0801 234 5678`. Grouped so a wrong digit is findable by eye. */
export function formatNgPhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (d.length !== 11) return phone;
  return `${d.slice(0, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
}
