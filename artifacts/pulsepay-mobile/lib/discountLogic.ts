/**
 * The instant-discount breakdown, for DISPLAY only.
 *
 * ## What this is not
 *
 * It is not what the customer is charged. The server quotes the discount inside each
 * purchase route from the same stored rules and debits the wallet accordingly; this
 * module exists so the checkout sheet can SHOW the breakdown — "Original ₦1,000,
 * Discount −₦20, Total ₦980" — rather than presenting a total with no explanation.
 *
 * That split is deliberate. If the client computed the price, a tampered client would
 * set its own price. Because it only computes a label, the worst a bad client can do is
 * misdescribe a saving on its own screen while still being charged correctly.
 *
 * ## Why it is duplicated from the server at all
 *
 * The alternative is a round trip per keystroke to price an amount the customer is
 * still typing. The rules are a small map fetched once and cached, and the arithmetic
 * is two lines. Kept deliberately identical in shape to `api-server/billerDiscounts.ts`
 * — including the clamps — so the number on screen matches the number charged.
 */

export type BillKind = 'airtime' | 'data' | 'cable' | 'electricity';

/** Exactly what `GET /api/billers/discounts` returns. */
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

/** Round to whole kobo, so a displayed figure cannot differ from the charged one. */
const kobo = (naira: number) => Math.round(naira * 100);
const toNaira = (k: number) => Math.round(k) / 100;

/**
 * The breakdown for one purchase. Mirrors the server's `quoteDiscount`, clamps included.
 *
 * Total by construction: a missing rule, a zero amount or a malformed value all yield a
 * zero discount, which renders as "no discount" rather than as an error.
 */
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

  // Never reach the face value: a zero or negative payable would be a free purchase,
  // and a negative debit is a credit. Same clamp as the server.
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

/**
 * The badge for a plan tile — "₦20 off", "2% off" — or null when there is no rule.
 *
 * Null rather than an empty string so a caller cannot accidentally render an empty
 * badge frame, which looks like a loading state that never resolves.
 */
export function discountBadge(quote: DiscountQuote): string | null {
  if (quote.discount <= 0) return null;
  if (quote.percent) return `${quote.percent}% off`;
  return `₦${quote.discount.toLocaleString('en-NG')} off`;
}
