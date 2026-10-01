import { fromKobo, toKobo } from "./kobo";

/**
 * What a bill costs after any discount the operator has configured.
 *
 * The badge that ADVERTISES a discount is deliberately not here. Its wording is product copy and is
 * allowed to differ per platform ("Save 2%" on mobile, "2% off" on web). The amount the customer pays
 * is not copy, and must never differ.
 */
export type BillKind = "airtime" | "data" | "cable" | "electricity";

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
  /** Set for a percentage discount (airtime), so the badge can say so. Null for a flat amount. */
  percent: number | null;
}

const normalise = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "");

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

  const faceKobo = toKobo(face);
  let discountKobo = 0;
  let percent: number | null = null;

  if (input.kind === "airtime") {
    const pct = lookup(rules.airtime, input.biller);
    if (pct > 0) {
      percent = Math.min(pct, 100);
      discountKobo = Math.round((faceKobo * percent) / 100);
    }
  } else {
    const table =
      input.kind === "data" ? rules.data : input.kind === "cable" ? rules.cable : rules.electricity;
    // Most specific first: a rule for this biller's plan, then the plan, then the biller.
    const flat = lookup(
      table,
      input.planId && input.biller ? `${input.biller}:${input.planId}` : null,
      input.planId,
      input.biller,
    );
    if (flat > 0) discountKobo = toKobo(flat);
  }

  // Never free: a misconfigured discount larger than the bill would otherwise vend for nothing.
  const maxDiscount = Math.max(0, faceKobo - 1);
  if (discountKobo > maxDiscount) discountKobo = maxDiscount;
  if (discountKobo < 0) discountKobo = 0;

  return {
    faceValue: fromKobo(faceKobo),
    discount: fromKobo(discountKobo),
    payable: fromKobo(faceKobo - discountKobo),
    percent,
  };
}
