import { koboToNumber, percentOfKobo, subKobo, toKobo } from "./money.js";
import { CASHBACK_MAX_FLAT_NGN, CASHBACK_MAX_PERCENT } from "./cashback/limits.js";

export type BillKind = "airtime" | "data" | "cable" | "electricity";

export interface DiscountRules {
  airtime?: Record<string, number>;
  data?: Record<string, number>;
  cable?: Record<string, number>;
  electricity?: Record<string, number>;
}

export const EMPTY_RULES: DiscountRules = {};

function lookup(table: Record<string, number> | undefined, ...keys: Array<string | null | undefined>): number {
  if (!table) return 0;
  const normalise = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const index = new Map<string, number>();
  for (const [k, v] of Object.entries(table)) index.set(normalise(k), Number(v));
  for (const key of keys) {
    if (!key) continue;
    const hit = index.get(normalise(key));
    if (hit !== undefined && Number.isFinite(hit) && hit > 0) return hit;
  }
  return 0;
}

export interface DiscountQuote {
  faceValue: number;
  discount: number;
  payable: number;
  percent: number | null;
}

export function quoteDiscount(input: {
  kind: BillKind;
  faceValue: number;
  biller?: string | null;
  planId?: string | null;
  rules?: DiscountRules;
}): DiscountQuote {
  const rules = input.rules ?? EMPTY_RULES;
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
      discountKobo = percentOfKobo(faceKobo, percent);
    }
  } else {
    const table =
      input.kind === "data" ? rules.data : input.kind === "cable" ? rules.cable : rules.electricity;
    const flat = lookup(
      table,
      input.planId && input.biller ? `${input.biller}:${input.planId}` : null,
      input.planId,
      input.biller,
    );
    if (flat > 0) discountKobo = toKobo(flat);
  }

  const maxDiscountKobo = Math.max(0, faceKobo - 1);
  if (discountKobo > maxDiscountKobo) discountKobo = maxDiscountKobo;
  if (discountKobo < 0) discountKobo = 0;

  const payableKobo = subKobo(faceKobo, discountKobo);
  return {
    faceValue: koboToNumber(faceKobo),
    discount: koboToNumber(discountKobo),
    payable: koboToNumber(payableKobo),
    percent,
  };
}

export function quoteDataPurchase(input: {
  faceValue: number;
  network: string;
  planId?: string | null;
  dataCommissionPercent: number;
  rules?: DiscountRules;
}): DiscountQuote {
  const flat = quoteDiscount({
    kind: "data",
    faceValue: input.faceValue,
    biller: input.network,
    planId: input.planId,
    rules: input.rules,
  });
  if (flat.discount > 0) return flat;
  return quoteDiscount({
    kind: "airtime",
    faceValue: input.faceValue,
    biller: input.network,
    rules: { airtime: { [input.network]: input.dataCommissionPercent } },
  });
}

export const APPLIED_DISCOUNT_KINDS = ["airtime", "data"] as const satisfies readonly BillKind[];

export function isAppliedDiscountKind(kind: string): boolean {
  return (APPLIED_DISCOUNT_KINDS as readonly string[]).includes(kind);
}

export function customerFacingDiscountRules(rules: DiscountRules): DiscountRules {
  const out: DiscountRules = {};
  for (const kind of APPLIED_DISCOUNT_KINDS) {
    const table = rules[kind];
    if (table && Object.keys(table).length > 0) out[kind] = table;
  }
  return out;
}

export function parseDiscountRules(raw: string | null | undefined): DiscountRules {
  if (!raw) return EMPTY_RULES;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_RULES;
    const out: DiscountRules = {};
    for (const kind of ["airtime", "data", "cable", "electricity"] as const) {
      const table = (parsed as Record<string, unknown>)[kind];
      if (!table || typeof table !== "object" || Array.isArray(table)) continue;
      const clean: Record<string, number> = {};
      for (const [k, v] of Object.entries(table as Record<string, unknown>)) {
        const n = typeof v === "number" ? v : parseFloat(String(v));
        if (Number.isFinite(n) && n > 0) clean[k] = n;
      }
      if (Object.keys(clean).length > 0) out[kind] = clean;
    }
    return out;
  } catch {
    return EMPTY_RULES;
  }
}

export const DISCOUNT_RULES_KEY = "biller_instant_discounts";

export async function getDiscountRules(): Promise<DiscountRules> {
  try {
    const { db } = await import("./db.js");
    const { bankControls } = await import("@workspace/db");
    const { eq } = await import("drizzle-orm");
    const [row] = await db
      .select({ value: bankControls.value })
      .from(bankControls)
      .where(eq(bankControls.key, DISCOUNT_RULES_KEY));
    const parsed = parseDiscountRules(row?.value);
    if (row?.value && Object.keys(parsed).length === 0) {
      console.warn(
        `[BillerDiscounts] ${DISCOUNT_RULES_KEY} is present but yielded no usable rules — ` +
          `check it is an object of { airtime|data|cable|electricity: { key: number } }.`,
      );
    }
    return parsed;
  } catch (err: any) {
    console.error(`[BillerDiscounts] could not read ${DISCOUNT_RULES_KEY}: ${err?.message}`);
    return EMPTY_RULES;
  }
}

/** Thrown when a rule table holds a rate the cashback engine would refuse. Nothing is saved. */
export class DiscountRulesInvalidError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid cashback rules: ${problems.join("; ")}`);
    this.name = "DiscountRulesInvalidError";
  }
}

/** Out-of-range values in a rule table (these rates now set cashback). Empty = valid. */
export function discountRuleProblems(rules: unknown): string[] {
  const problems: string[] = [];
  if (!rules || typeof rules !== "object") return problems;
  const r = rules as Record<string, unknown>;
  const each = (kind: "airtime" | "data", max: number, unit: (v: number) => string) => {
    const table = r[kind];
    if (!table || typeof table !== "object" || Array.isArray(table)) return;
    for (const [k, raw] of Object.entries(table as Record<string, unknown>)) {
      const v = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(v)) problems.push(`${kind}.${k} must be a number`);
      else if (v < 0 || v > max) problems.push(`${kind}.${k}: ${unit(v)} is outside the allowed range (max ${unit(max)})`);
    }
  };
  each("airtime", CASHBACK_MAX_PERCENT, (v) => `${v}%`);
  each("data", CASHBACK_MAX_FLAT_NGN, (v) => `₦${v}`);
  return problems;
}

export async function setDiscountRules(rules: unknown): Promise<DiscountRules> {
  const asObject = typeof rules === "string" ? (() => { try { return JSON.parse(rules); } catch { return {}; } })() : rules;
  const problems = discountRuleProblems(asObject);
  if (problems.length) throw new DiscountRulesInvalidError(problems);
  const parsed = parseDiscountRules(typeof rules === "string" ? rules : JSON.stringify(rules ?? {}));
  const clean = customerFacingDiscountRules(parsed);
  const value = JSON.stringify(clean);
  const { db } = await import("./db.js");
  const { bankControls } = await import("@workspace/db");
  await db
    .insert(bankControls)
    .values({ key: DISCOUNT_RULES_KEY, value })
    .onConflictDoUpdate({ target: bankControls.key, set: { value, updatedAt: new Date() } });
  return clean;
}
