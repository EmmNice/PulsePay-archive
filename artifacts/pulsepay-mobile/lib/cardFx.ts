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
