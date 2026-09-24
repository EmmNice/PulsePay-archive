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
  acceptable: boolean;
}

export interface WithdrawPreview {
  currency: string;
  amount: number;
  cardBalance: number;
  sufficientBalance: boolean;
  withdrawalPending: boolean;
  minimumUsd?: number | null;
  meetsMinimum?: boolean;
  conversion: {
    amountUsd?: number;
    grossNgn: number;
    feeNgn: number;
    amountNgn: number;
    baseRate: number;
    effectiveRate: number;
  };
}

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

export function formatCardAmount(amount: number, currency: string | undefined): string {
  const value = Number.isFinite(amount) ? amount : 0;
  const formatted = value.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const code = (currency ?? '').toUpperCase();
  if (code === 'USD') return `$${formatted}`;
  if (code === 'NGN') return `₦${formatted}`;
  return `${code ? `${code} ` : ''}${formatted}`;
}
