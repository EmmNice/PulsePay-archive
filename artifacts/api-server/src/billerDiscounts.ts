import { koboToNumber, percentOfKobo, subKobo, toKobo } from "./money.js";

/**
 * Instant checkout discounts for bills — the pure arithmetic.
 *
 * ## What a "discount" is here, precisely
 *
 * The customer chooses a FACE VALUE (₦1,000 of airtime). We deliver that full face
 * value to the telco and debit the customer LESS than it (₦980). The difference is
 * our commission on the sale, handed to the customer as an instant saving instead of
 * being kept as margin.
 *
 * Two things follow, and both are load-bearing:
 *
 *   1. **The discount never reduces what is delivered.** A ₦1,000 top-up at 2% is
 *      still ₦1,000 of airtime; only the debit is ₦980. Applying the discount to the
 *      vend instead would silently give the customer less than they asked for.
 *   2. **There is no second ledger entry.** Nothing is credited back afterwards, so
 *      there is no payout to reconcile and no window in which the customer is owed
 *      money. One debit, already net.
 *
 * This mechanism is not new — airtime has shipped it since `airtime_commission_percent`
 * replaced a hardcoded `0.95` multiplier. What is new is that the rate can differ per
 * network, that data/cable/electricity can carry a FLAT naira discount per plan, and
 * that the client can be told the breakdown so the sheet can show it.
 *
 * ## Why the arithmetic is in kobo
 *
 * `1000 * (1 - 2/100)` in floating point, then `.toFixed(2)`, can lose a kobo. Every
 * figure here is an integer number of kobo until the last step, which is the same rule
 * the rest of the money path follows (see `money.ts`).
 *
 * ## Why this module has no database import
 *
 * It takes the rules as an argument. That makes the money math unit-testable without a
 * database, and it keeps "what is the discount" separate from "where are the rules
 * stored" — the second has already changed once.
 */

export type BillKind = "airtime" | "data" | "cable" | "electricity";

/**
 * The admin-managed rules, as stored.
 *
 * `airtime` is PERCENT per network — a percentage is the only sane unit when the
 * customer picks an arbitrary amount. The rest are FLAT NAIRA per plan/biller, because
 * those are fixed-price products and a flat "₦20 off this bundle" is what a commercial
 * team actually negotiates.
 *
 * Keys are matched case-insensitively (see `lookup`), because the same biller arrives
 * as `MTN`, `mtn` and `Mtn` from three different directions.
 */
export interface DiscountRules {
  /** network → percent off. e.g. `{ MTN: 2, AIRTEL: 3 }` */
  airtime?: Record<string, number>;
  /** planId → flat naira off. e.g. `{ "mtn-1.5gb-30": 20 }` */
  data?: Record<string, number>;
  /** biller or `BILLER:plan` → flat naira off. */
  cable?: Record<string, number>;
  /** disco → flat naira off. */
  electricity?: Record<string, number>;
}

export const EMPTY_RULES: DiscountRules = {};

/** Case- and separator-insensitive lookup, so `MTN`/`mtn`/`9mobile` all resolve. */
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
  /** What the customer chose, and what gets delivered. Naira. */
  faceValue: number;
  /** The saving. Naira, never negative, never ≥ faceValue. */
  discount: number;
  /** What the wallet is debited. Naira. */
  payable: number;
  /** For display: the percent, when the rule was a percentage. */
  percent: number | null;
}

/**
 * The quote for one purchase.
 *
 * Deliberately total: every branch returns a valid quote, and a missing or malformed
 * rule yields `discount: 0` — i.e. the customer pays face value, which is exactly the
 * behaviour before any rule existed. A discount system that can throw would take the
 * whole purchase down with it.
 */
export function quoteDiscount(input: {
  kind: BillKind;
  faceValue: number;
  /** Airtime/data: the network. Cable: the biller. Electricity: the disco. */
  biller?: string | null;
  /** Data: the provider's plan id. Cable: the plan/bouquet code. */
  planId?: string | null;
  rules?: DiscountRules;
}): DiscountQuote {
  const rules = input.rules ?? EMPTY_RULES;
  const face = Number(input.faceValue);

  // A non-positive or unparseable face value has no discount to compute. The caller's
  // own validation refuses the purchase; this must not turn it into NaN first.
  if (!Number.isFinite(face) || face <= 0) {
    return { faceValue: 0, discount: 0, payable: 0, percent: null };
  }

  const faceKobo = toKobo(face);
  let discountKobo = 0;
  let percent: number | null = null;

  if (input.kind === "airtime") {
    const pct = lookup(rules.airtime, input.biller);
    if (pct > 0) {
      /*
       * Clamped at 100%. A fat-fingered "200" in the admin panel would otherwise
       * produce a negative payable — i.e. paying the customer to buy airtime.
       */
      percent = Math.min(pct, 100);
      discountKobo = percentOfKobo(faceKobo, percent);
    }
  } else {
    const table =
      input.kind === "data" ? rules.data : input.kind === "cable" ? rules.cable : rules.electricity;
    /*
     * Plan-specific first, then the biller as a fallback, so an operator can set one
     * rate for all of DStv and override a single bouquet.
     */
    const flat = lookup(
      table,
      input.planId && input.biller ? `${input.biller}:${input.planId}` : null,
      input.planId,
      input.biller,
    );
    if (flat > 0) discountKobo = toKobo(flat);
  }

  /*
   * A discount can never reach the face value.
   *
   * Left unclamped, a ₦20 flat rule on a ₦20 electricity top-up would debit ₦0 — a
   * free purchase that still costs us the full vend — and a rule larger than the
   * amount would go negative, which `debitWallet` would treat as a CREDIT. Capping
   * one kobo short keeps every purchase a real debit.
   */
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

/**
 * The quote for a DATA purchase, in one place, so the price a customer is SHOWN and the price
 * they are CHARGED come from the same arithmetic and cannot drift.
 *
 * Data has two admin knobs and a precedence between them:
 *
 *   1. a FLAT per-plan discount (`biller_instant_discounts.data`), which is what a commercial
 *      team negotiates for a fixed-price bundle ("₦20 off this plan"), and
 *   2. a blanket PERCENTAGE (`data_commission_percent`, default 0) as the fallback when no flat
 *      rule covers the plan.
 *
 * The flat rule wins when present; otherwise the percentage applies via the airtime branch (the
 * only percentage path in `quoteDiscount`). This mirrors exactly what `POST /api/data/topup`
 * did inline — it now calls this, and so does `GET /api/data/plans`, which is the whole point:
 * the "not applying in the app" bug was that the display path never consulted either control, so
 * the customer saw the raw provider price while being debited the discounted one.
 */
export function quoteDataPurchase(input: {
  faceValue: number;
  /** The network, e.g. "MTN". */
  network: string;
  /** The provider's plan id, for a plan-specific flat rule. */
  planId?: string | null;
  /** `data_commission_percent`, the blanket fallback rate. */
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
    kind: "airtime", // percentage branch — the blanket fallback rate
    faceValue: input.faceValue,
    biller: input.network,
    rules: { airtime: { [input.network]: input.dataCommissionPercent } },
  });
}

/**
 * The kinds whose discount rules the PURCHASE ROUTES actually apply.
 *
 * ## The bug this constant exists to make impossible
 *
 * Only airtime and data are here, and that is not an oversight — it is the whole point.
 * `POST /api/cable/pay` and `POST /api/electricity/pay` never call `quoteDiscount`. They
 * compute `amount + computeUtilityConvenienceFee()` and debit that. So a `cable` or
 * `electricity` rule in this table has never changed a single debit.
 *
 * Meanwhile `GET /api/billers/discounts` served the whole table, and the mobile cable
 * screen rendered it: a ₦2,150 DSTV Padi package with a `cable: { DSTV: 200 }` rule
 * displayed "₦2,150 · pay ₦1,950" and a green "Save ₦200" pill, then posted `amount:
 * "2150"` and the customer was debited ₦2,150 plus the convenience fee. The saving was
 * pure client-side fiction, and it was fiction in the direction that makes a bank look
 * like it is lying about a price.
 *
 * It is easy to see how it happened: the operator wanted a ₦200 CONVENIENCE FEE, found a
 * box labelled with the biller's name and a naira amount, and typed 200 into the discount
 * table. Nothing pushed back, because this table cannot express a markup at all —
 * `parseDiscountRules` drops zero and negatives, `lookup` returns only positives, and
 * `quoteDiscount` only ever subtracts. The markup knob is `utility_convenience_fee` in
 * `bank_controls`, on a different admin tab, consumed by `computeUtilityConvenienceFee`
 * in fees.ts.
 *
 * So rather than leave a table half of which is live and half of which is decorative,
 * the dead half stops being served and stops being writable. See
 * `customerFacingDiscountRules` and `setDiscountRules`.
 */
export const APPLIED_DISCOUNT_KINDS = ["airtime", "data"] as const satisfies readonly BillKind[];

/** Whether a purchase route actually honours this kind's discount rules. */
export function isAppliedDiscountKind(kind: string): boolean {
  return (APPLIED_DISCOUNT_KINDS as readonly string[]).includes(kind);
}

/**
 * The rules a customer client is allowed to see: only the ones that change a debit.
 *
 * A client cannot be trusted to know which kinds are live — that knowledge lives in the
 * purchase routes — so it is enforced at the boundary instead of documented in a comment
 * a future screen will not read. A screen that renders whatever this returns cannot
 * invent a saving the server will not honour, because it never receives one.
 */
export function customerFacingDiscountRules(rules: DiscountRules): DiscountRules {
  const out: DiscountRules = {};
  for (const kind of APPLIED_DISCOUNT_KINDS) {
    const table = rules[kind];
    if (table && Object.keys(table).length > 0) out[kind] = table;
  }
  return out;
}

/** Parse the stored JSON, tolerating anything malformed as "no discounts". */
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
        // Zero and negatives are dropped rather than stored: "no discount" is the
        // absence of a rule, and a negative would be a surcharge nobody asked for.
        if (Number.isFinite(n) && n > 0) clean[k] = n;
      }
      if (Object.keys(clean).length > 0) out[kind] = clean;
    }
    return out;
  } catch {
    /*
     * Malformed JSON disables discounts rather than failing the purchase. Logged by
     * the caller — the storage layer knows which key it was reading.
     */
    return EMPTY_RULES;
  }
}


/* ────────────────────────────────────────────────────────────────────────────
 * Storage. Kept below the pure functions above, which import no database.
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * The `bank_controls` key the rules live under.
 *
 * A single JSON row rather than a column per biller, and rather than a new table: the
 * shape is a small map that an operator edits as a unit, the set of billers changes
 * without a migration, and `bills_product_map_9psb` already establishes the pattern for
 * admin-managed JSON config in this table.
 */
export const DISCOUNT_RULES_KEY = "biller_instant_discounts";

/** Read the rules. Never throws — a bad row means "no discounts", not a failed sale. */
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
      // Distinguishes "nothing configured" from "configured wrongly": the second is a
      // commercial setting silently not applying, which nobody would otherwise notice.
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

/**
 * Replace the rules. Validated through `parseDiscountRules` so only clean values land.
 *
 * Cable and electricity entries are DROPPED on write, not merely ignored on read. A
 * setting that saves without complaint and then does nothing is how the phantom-saving
 * bug was created in the first place: an operator typed 200 into a cable box meaning a
 * fee, the write succeeded, and the only visible consequence was customers being shown a
 * discount nobody would honour. Refusing the write means the next operator who tries it
 * finds out immediately, from the panel, instead of from a customer complaint.
 *
 * Dropping rather than erroring is deliberate: a PUT carries the whole object, so an
 * admin saving an unrelated airtime change should not be rejected because a legacy cable
 * key is still sitting in the payload. The route reports what it discarded.
 */
export async function setDiscountRules(rules: unknown): Promise<DiscountRules> {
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
