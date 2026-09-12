/**
 * The merchant on a card transaction.
 *
 * ## Why this file holds almost no logic
 *
 * The server does the work. It stores the provider's raw descriptor, parses it,
 * looks the brand up once for the whole platform, and sends each transaction a
 * finished `displayLabel` plus an optional `merchant` object with complete logo
 * URLs. This module only picks a theme variant and refuses a URL it cannot render.
 *
 * That split is deliberate and it is the same one `lib/billerLogos.ts` documents:
 * no client-side URL composition, no CDN hostname, no client id, no knowledge of
 * which logo provider is in use. Replacing the provider is a server change plus a
 * backfill, not a release that has to reach every installed handset.
 *
 * It also means the descriptor parser — which is heuristic and will keep improving
 * — lives in exactly one place. If it lived here, every improvement would need a
 * store release, and old and new app versions would disagree about what the same
 * transaction was called.
 */

/** The `merchant` object the server attaches to a card transaction. */
export interface CardTransactionMerchant {
  key: string;
  label: string;
  logoUrl: string | null;
  /** The dark-theme mark. Null when the server has not composed one. */
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

/**
 * A card transaction as `GET /api/cards/:cardId/transactions` returns it.
 *
 * Only the fields this app actually reads. The endpoint returns more — FX
 * snapshots, reversal columns — and listing them here would imply a dependency
 * the screens do not have.
 */
export interface CardTransaction {
  id: number;
  amount: string;
  currency: string;
  type: string;
  status: string;
  description: string | null;
  /**
   * What to show the customer, resolved server-side.
   *
   * Already falls back through curated label → parsed descriptor → raw
   * description, so this is never empty for a row the server produced. Typed
   * optional anyway: an app build can outlive a server rollback, and a missing
   * field must degrade to the description rather than render "undefined".
   */
  displayLabel?: string | null;
  merchantName?: string | null;
  merchantCity?: string | null;
  merchantCountry?: string | null;
  merchant?: CardTransactionMerchant | null;
  createdAt: string | null;

  /*
   * ── FIELDS THE RECEIPT VIEW READS ───────────────────────────────────────────
   *
   * Added when the transaction rows on `card-detail.tsx` became tappable. The endpoint has always
   * returned these — it spreads the whole `card_transactions` row and withholds only
   * `merchantMid` — so this is a widening of what the app ADMITS to reading, not a new dependency
   * on the server.
   *
   * All optional and all nullable, for the reason given for `displayLabel` above and one more: the
   * provider-identity columns were added by a later migration, so genuinely historical rows have
   * none of them. A receipt must render for a 2024 row as well as a 2026 one.
   */

  /**
   * The reference the customer can quote to support, in the provider's own namespace.
   *
   * Three columns rather than one, deliberately never conflated — see the schema note on
   * `card_transactions`. `providerReference` is the one to show; `providerTransactionId` and the
   * legacy untyped `providerRef` are the fallbacks for rows that predate it.
   */
  providerReference?: string | null;
  providerTransactionId?: string | null;
  /** Legacy untyped provider identifier, retained for audit/history compatibility. */
  providerRef?: string | null;
  /**
   * Issuer namespace for exact transaction identity, e.g. "swerv". **NEVER RENDERED.**
   *
   * It is kept because a provider reference is only unique WITHIN an issuer, so identity and
   * dedupe both need to know which issuer minted it — two rails can legitimately mint the same
   * reference string, and treating them as one transaction would collapse two real charges.
   *
   * It must not reach a customer's screen. The card transaction ticket rendered it as "Processed
   * by: swerv" and the customer reported it: they bank with PulsePay, and who PulsePay banks with
   * is not their business. Admin surfaces are the opposite case and may show it, because staff
   * correspond with the issuer directly.
   *
   * `lib/__tests__/cardTicketPresentation.test.ts` enforces the "never rendered" half.
   */
  providerName?: string | null;
  /** Merchant Category Code, e.g. "5815". Shown only when the provider sent one. */
  merchantMcc?: string | null;
  /** Whether PulsePay judged this charge part of a subscription. */
  isRecurring?: boolean | null;
}

/**
 * Brandfetch requires a Referer on logo requests and React Native's `Image` sends
 * none.
 *
 * Re-exported from the biller module rather than redeclared, so the two cannot
 * drift apart — a logo working on the airtime screen and silently failing in the
 * card ledger would be a genuinely confusing bug to chase.
 */
export { LOGO_REQUEST_HEADERS } from './billerLogos';

/**
 * The logo to render for a merchant, or null.
 *
 * Dark preferred on a dark theme, light as the fallback rather than nothing: a
 * merchant with no dark variant composed is the common case, and a light mark on a
 * dark screen is a cosmetic compromise where no mark at all is a worse one.
 */
export function merchantLogoUrl(
  merchant: CardTransactionMerchant | null | undefined,
  theme: 'light' | 'dark' = 'light',
): string | null {
  if (!merchant) return null;
  const preferred = theme === 'dark' ? merchant.logoUrlDark : merchant.logoUrl;
  const url = (preferred ?? merchant.logoUrl ?? '').trim();
  if (!url) return null;

  /*
   * https only. This value goes straight into an image source, and an http:// URL
   * is blocked by App Transport Security on iOS and by cleartext policy on modern
   * Android — producing a blank tile that looks like a bug in this app rather than
   * a bad row on the server.
   */
  if (!url.startsWith('https://')) return null;
  return url;
}

/** Fallback tile colours for a merchant the server sent no palette for. */
const NEUTRAL_TILE = { bg: '#44506B', fg: '#FFFFFF' } as const;

/**
 * Tile colours, always. Never null.
 *
 * A transaction row must render whether or not the merchant is known, so this is
 * total by design — the caller has no null branch to forget.
 */
export function merchantTile(merchant: CardTransactionMerchant | null | undefined): {
  bg: string;
  fg: string;
} {
  const bg = merchant?.bg?.trim();
  const fg = merchant?.fg?.trim();
  return {
    bg: bg && bg.startsWith('#') ? bg : NEUTRAL_TILE.bg,
    fg: fg && fg.startsWith('#') ? fg : NEUTRAL_TILE.fg,
  };
}

/**
 * What to print on the row.
 *
 * The order matters and mirrors the server's own: the curated brand label wins,
 * then the server's parsed label, then the raw description. The final literal is
 * for a row that somehow has none of those, which should be impossible and must
 * still not render blank.
 */
export function transactionTitle(tx: CardTransaction): string {
  const merchantLabel = tx.merchant?.label?.trim();
  if (merchantLabel) return merchantLabel;

  /*
   * PulsePay's own operations are named BEFORE the raw description is trusted.
   *
   * Reported as the card statement not looking "premium and standard": the rows read `(FUNDING)`,
   * `Fund NGN card ...`, `Card issuance f...`, `Withdraw to wa...`. Those are internal ledger
   * descriptions — the words the code writes for itself — and a statement is the most formal thing a
   * bank shows a customer. No tier-one statement prints a parenthesised enum.
   */
  const own = ownOperationLabel(tx);
  if (own) return own.title;

  const display = tx.displayLabel?.trim();
  if (display) return display;

  const description = tx.description?.trim();
  if (description) return description;

  return 'Card transaction';
}

/** A PulsePay operation on the card — not a merchant. */
export interface OwnOperation {
  /** Statement wording. */
  title: string;
  /** Which glyph the tile draws. A card operation is not a merchant and gets no initials. */
  icon: 'arrow-down-left' | 'arrow-up-right' | 'credit-card' | 'percent' | 'rotate-ccw';
}

/**
 * Recognise PulsePay's own card operations and name them the way a statement should.
 *
 * ## Why match on the description at all
 *
 * These rows have no merchant — nobody was paid, the money moved between the customer's own card and
 * their own wallet, or a fee was charged. The server writes them for its own bookkeeping
 * (`(FUNDING)`, `Fund NGN card 1234`, `Card issuance fee`), and until now the statement printed those
 * strings verbatim, initials and all: `FU`, `FN`, `WT`, `CI`.
 *
 * Matching is deliberately conservative — anchored, case-insensitive, on phrases the server actually
 * writes. Anything unrecognised falls through untouched, so a real merchant is never relabelled and a
 * new operation shows its raw description rather than being silently mis-named. Being wrong about a
 * merchant on a statement is worse than being plain.
 *
 * Kept as data rather than a chain of ifs so the set is readable as a whole, which is what makes it
 * obvious when one is missing.
 */
const OWN_OPERATIONS: ReadonlyArray<{ match: RegExp; title: string; icon: OwnOperation['icon'] }> = [
  /*
   * REFUNDS COME FIRST, and the order is load-bearing.
   *
   * A refund back onto the card is funding-shaped: the server records it on the same `FUNDING`
   * channel a top-up arrives on, and its label used to be resolved from that channel — so
   * `Card Top-Up` reached this list, matched the top-up entry below, and a refund of a charge was
   * printed to the customer as money they had paid in. The server now sends `Refund to card`, and
   * this ordering is what stops it being mapped back: a refund recognised on EITHER the label or
   * the raw `Refund of tx #… to card: …` description wins before any top-up pattern is tried, so a
   * statement stays correct even against a server that has been rolled back to the old label.
   */
  { match: /^refund\b/i, title: 'Refund to card', icon: 'rotate-ccw' },
  { match: /^refund\s+of\s+tx\s+#\d+\s+to\s+card\b/i, title: 'Refund to card', icon: 'rotate-ccw' },
  { match: /^reversal\b/i, title: 'Reversal', icon: 'rotate-ccw' },
  // Money onto the card. Raw ledger variants all become one customer-facing label.
  { match: /^\(?\s*funding\s*\)?$/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^fund(ing)?\b.*card/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^fund\s+from\b/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^card\s+fund(ing|ed)/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^card\s+top[ -]?up$/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  // Money off the card, back to the wallet it came from.
  { match: /^withdraw(al)?\b.*wallet/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  { match: /^wallet\s+withdrawal$/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  { match: /^\(?\s*withdraw\s*\)?$/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  { match: /^card\s+withdraw(al)?/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  // Fees. Named in full — a truncated "Card issuance f…" is the shape that prompted this.
  { match: /issuance\s+fee/i, title: 'Card issuance fee', icon: 'credit-card' },
  { match: /maintenance\s+fee/i, title: 'Card maintenance fee', icon: 'percent' },
  { match: /(failed|declined)\s+.*fee/i, title: 'Declined transaction fee', icon: 'percent' },
  { match: /fx|exchange\s+rate|spread/i, title: 'Currency conversion', icon: 'percent' },
];

export function ownOperationLabel(tx: CardTransaction): OwnOperation | null {
  /*
   * A row with a resolved merchant is a purchase, full stop — never reinterpreted, however its
   * description happens to read. A shop legitimately called "Fund" must keep its own name.
   */
  if (tx.merchant?.label?.trim()) return null;

  const candidates = [tx.displayLabel, tx.description]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  if (candidates.length === 0) return null;

  /*
   * Test each representation independently. Concatenating displayLabel and description made
   * `(FUNDING)` become `(FUNDING) (FUNDING)`, defeating the anchored recogniser and leaking an
   * FF/FU merchant-style fallback for an operation that has no merchant.
   */
  for (const candidate of OWN_OPERATIONS) {
    if (candidates.some((value) => candidate.match.test(value))) {
      return { title: candidate.title, icon: candidate.icon };
    }
  }
  return null;
}

/**
 * Up to two initials, for a merchant with no logo and no server-supplied mark.
 *
 * Duplicates `cards/merchantTheme.ts` on the server, deliberately. The server's
 * value is preferred and this is only reached when a row predates the merchant
 * columns — so the alternative to a small duplicated helper is a blank tile on
 * every historical transaction.
 */
export function initialsFor(title: string): string {
  const words = String(title ?? '')
    .trim()
    .split(/\s+/)
    .filter((w) => /[a-z0-9]/i.test(w));

  if (words.length === 0) return '?';
  if (words.length === 1) {
    return (words[0].replace(/[^a-z0-9]/gi, '').slice(0, 2) || '?').toUpperCase();
  }
  return (
    words
      .slice(0, 2)
      .map((w) => w.replace(/[^a-z0-9]/gi, '').charAt(0))
      .filter(Boolean)
      .join('') || '?'
  ).toUpperCase();
}

/**
 * The secondary line: where the card was used.
 *
 * Returns null rather than an empty string when there is no location, so the
 * caller renders no element at all instead of an empty one that still takes
 * vertical space and misaligns the row.
 */
export function merchantLocation(tx: CardTransaction): string | null {
  const parts = [tx.merchantCity?.trim(), tx.merchantCountry?.trim()].filter(
    (p): p is string => !!p && p.length > 0,
  );
  if (parts.length === 0) return null;
  // Title-case a city the acquirer sent in capitals, so "LEKKI" reads as "Lekki"
  // next to a title that has already been cleaned up.
  return parts
    .map((p) => (p === p.toUpperCase() && p.length > 3 ? p.charAt(0) + p.slice(1).toLowerCase() : p))
    .join(', ');
}
