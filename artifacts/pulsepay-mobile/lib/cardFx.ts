/**
 * Card funding FX preview — pure logic, extracted from card-detail.tsx so it
 * can be unit tested without a component renderer.
 *
 * Mirrors `quoteNgnToUsd` on the server (api-server/src/cards/fx.ts) and the
 * identical computation in web's VirtualCards.tsx `fundPreview`, INCLUDING the
 * 2dp rounding. If this ever diverges from either of those, the customer is
 * shown one figure and charged another.
 *
 * This did not exist on mobile at all before — funding a USD card here showed
 * no rate, no computed dollar amount, and no min/max validation, so a customer
 * committed a naira amount with zero idea what it would become in dollars.
 */
export interface CardFx {
  baseRate: number;
  effectiveRate: number;
  markupRate: number;
  spreadIncluded: boolean;
  isActive: boolean;
  minFundNgn: number | null;
  maxFundNgn: number | null;
  display: string;
}

export interface FundPreview {
  amountUsd: number;
  belowMin: boolean;
  aboveMax: boolean;
  tooSmall: boolean;
  /** True only when this amount can actually be submitted for funding. */
  acceptable: boolean;
}

/**
 * What `GET /api/cards/:cardId/withdraw/preview` returns.
 *
 * Withdrawal is quoted by the SERVER, unlike funding which mirrors the arithmetic here.
 * The difference is deliberate: a withdrawal deducts the conversion fee from the proceeds
 * and the server locks that quote onto the withdrawal row, so the only figure that matters
 * is the one the server will actually honour. Recomputing it on the client would create a
 * second answer that can disagree with the one the customer is paid.
 */
export interface WithdrawPreview {
  currency: string;
  amount: number;
  cardBalance: number;
  sufficientBalance: boolean;
  /** True when a withdrawal is already awaiting issuer confirmation on this card. */
  withdrawalPending: boolean;
  /**
   * The issuer's floor for moving money OFF a card, in dollars — `null` for a naira card,
   * where the dollar figure does not apply.
   *
   * Comes from the server so there is one source for the number. Swerv refuses anything under
   * $1, and before this was published the form accepted $0.50, took the customer's PIN, and
   * only then relayed "minimum withdrawal amount is 1 USD" from the provider.
   */
  minimumUsd?: number | null;
  /** False when the typed amount is under `minimumUsd`. Server-computed, so it cannot disagree. */
  meetsMinimum?: boolean;
  conversion: {
    amountUsd?: number;
    /** Naira the amount is worth before the conversion fee. */
    grossNgn: number;
    /** The conversion fee, shown separately rather than hidden in the rate. */
    feeNgn: number;
    /** What the customer actually receives. */
    amountNgn: number;
    baseRate: number;
    effectiveRate: number;
  };
}

/**
 * Computes the USD preview for a proposed NGN funding amount.
 *
 * Returns null when there is nothing to preview yet (no rate loaded, or the
 * amount is not a positive number) — callers should render nothing rather
 * than a $0.00 placeholder in that case.
 */
export function computeFundPreview(fx: CardFx | null | undefined, fundNgn: number): FundPreview | null {
  if (!fx || !Number.isFinite(fundNgn) || fundNgn <= 0) return null;
  const amountUsd = parseFloat((fundNgn / fx.effectiveRate).toFixed(2));
  const belowMin = fx.minFundNgn !== null && fundNgn < fx.minFundNgn;
  const aboveMax = fx.maxFundNgn !== null && fundNgn > fx.maxFundNgn;
  return {
    amountUsd,
    belowMin,
    aboveMax,
    tooSmall: amountUsd <= 0,
    acceptable: !belowMin && !aboveMax && amountUsd > 0 && fx.isActive,
  };
}


/**
 * Format a card's balance in the card's OWN currency.
 *
 * `CardItem` used `formatNaira()` unconditionally, so a USD card's balance
 * rendered as "₦2.18" — the right number labelled as the wrong currency, on the
 * card face itself. A customer reading that has no way to know whether they
 * hold two naira or two dollars, and the two differ by ~1,650x.
 *
 * Deliberately takes the currency explicitly rather than defaulting: a card
 * whose currency we do not know must not be silently labelled naira, which is
 * exactly how the original bug read.
 */
export function formatCardAmount(amount: number, currency: string | undefined): string {
  const value = Number.isFinite(amount) ? amount : 0;
  const formatted = value.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const code = (currency ?? '').toUpperCase();
  if (code === 'USD') return `$${formatted}`;
  if (code === 'NGN') return `₦${formatted}`;
  // Unknown currency: show the code rather than guessing a symbol.
  return `${code ? `${code} ` : ''}${formatted}`;
}
