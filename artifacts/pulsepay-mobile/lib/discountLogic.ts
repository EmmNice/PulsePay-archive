export type BillKind = 'airtime' | 'data' | 'cable' | 'electricity';

export interface DiscountRules {
  airtime?: Record<string, number>;
  data?: Record<string, number>;
  cable?: Record<string, number>;
  electricity?: Record<string, number>;
}

export interface DiscountQuote {
  faceValue: number;
  discount: number;
  payable: number;
  percent: number | null;
}

const normalise = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, '');

function lookup(
  table: Record<string, number> | undefined,
  ...keys: Array<string | null | undefined>
): number {
  if (!table) return 0;
  const index = new Map<string, number>();
  for (const [k, v] of Object.entries(table)) index.set(normalise(k), Number(v));
  for (const key of keys) {
    if (!key) continue;
    const hit = index.get(normalise(key));
    if (hit !== undefined && Number.isFinite(hit) && hit > 0) return hit;
  }
  return 0;
}

const kobo = (naira: number) => Math.round(naira * 100);
const toNaira = (k: number) => Math.round(k) / 100;

export function quoteDiscount(input: {
  kind: BillKind;
  faceValue: number;
  biller?: string | null;
  planId?: string | null;
  rules?: DiscountRules;
}): DiscountQuote {
  const rules = input.rules ?? {};
  const face = Number(input.faceValue);
  if (!Number.isFinite(face) || face <= 0) {
    return { faceValue: 0, discount: 0, payable: 0, percent: null };
  }

  const faceKobo = kobo(face);
  let discountKobo = 0;
  let percent: number | null = null;

  if (input.kind === 'airtime') {
    const pct = lookup(rules.airtime, input.biller);
    if (pct > 0) {
      percent = Math.min(pct, 100);
      discountKobo = Math.round((faceKobo * percent) / 100);
    }
  } else {
    const table =
      input.kind === 'data' ? rules.data : input.kind === 'cable' ? rules.cable : rules.electricity;
    const flat = lookup(
      table,
      input.planId && input.biller ? `${input.biller}:${input.planId}` : null,
      input.planId,
      input.biller,
    );
    if (flat > 0) discountKobo = kobo(flat);
  }

  const maxDiscount = Math.max(0, faceKobo - 1);
  if (discountKobo > maxDiscount) discountKobo = maxDiscount;
  if (discountKobo < 0) discountKobo = 0;

  return {
    faceValue: toNaira(faceKobo),
    discount: toNaira(discountKobo),
    payable: toNaira(faceKobo - discountKobo),
    percent,
  };
}

export function discountBadge(quote: DiscountQuote): string | null {
  if (quote.discount <= 0) return null;
  if (quote.percent) return `Save ${quote.percent}%`;
  return `Save ₦${quote.discount.toLocaleString('en-NG')}`;
}
