import { lagosYmd } from "@workspace/statement-period";

import {
  categorise,
  categoryLabel,
  isSettled,
  netMoneyFlow,
  spendByMerchant,
  type CategorisableTransaction,
} from "../fin/categorise.js";

/**
 * Spending analytics for Money Manager.
 *
 * Totals and categories come from `netMoneyFlow` in fin/categorise.ts, the same function behind the
 * Money tab and Fin, so every screen agrees on what was spent. Moves between the customer's own
 * balances (Vault, card funding) are not spending and are left out, as they are there.
 */

export interface LedgerRow extends CategorisableTransaction {
  id: number;
  /** Who paid or was paid, from transaction_origins, when known. */
  payee?: string | null;
}

export interface CustomCategory {
  id: number;
  name: string;
  matchTerms: string[];
  monthlyLimit: number | null;
}

export type Granularity = "day" | "month";

export interface SeriesPoint {
  key: string;
  moneyIn: number;
  moneyOut: number;
  net: number;
  /** Running total of `net` from the start of the range. */
  cumulative: number;
}

export interface CategoryShare {
  key: string;
  label: string;
  total: number;
  count: number;
  share: number;
}

export interface Analytics {
  from: string;
  to: string;
  granularity: Granularity;
  totals: { moneyIn: number; moneyOut: number; net: number; transactionCount: number };
  series: SeriesPoint[];
  categories: CategoryShare[];
  customCategories: Array<{ id: number; name: string; spent: number; count: number; limit: number | null }>;
  topPayees: Array<{ name: string; total: number; count: number }>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function at(tx: { createdAt?: Date | string | null }): Date | null {
  const raw = tx.createdAt;
  const d = raw instanceof Date ? raw : new Date(String(raw ?? ""));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function inRange<T extends { createdAt?: Date | string | null }>(rows: readonly T[], from: Date, until: Date): T[] {
  return rows.filter((r) => {
    const d = at(r);
    return d !== null && d >= from && d < until;
  });
}

/** Signed effect of one row on spending: positive money in, negative money out, 0 if not counted. */
export function flowOf(tx: CategorisableTransaction): { moneyIn: number; moneyOut: number } {
  if (!isSettled(tx)) return { moneyIn: 0, moneyOut: 0 };
  const cat = categorise(tx);
  const amount = Math.abs(Number(tx.amount) || 0);
  if (cat.flow === "internal" || amount === 0) return { moneyIn: 0, moneyOut: 0 };
  if (cat.flow === "in") return { moneyIn: amount, moneyOut: 0 };
  // A refund reduces spending only where it offsets a known charge, matching netMoneyFlow.
  if (cat.flow === "refund") return { moneyIn: 0, moneyOut: cat.offsets ? -amount : 0 };
  return { moneyIn: 0, moneyOut: amount };
}

export function matchesCustomCategory(tx: LedgerRow, category: CustomCategory): boolean {
  if (!category.matchTerms.length) return false;
  if (categorise(tx).flow !== "out" || !isSettled(tx)) return false;
  const text = `${tx.note ?? ""} ${tx.transferNote ?? ""} ${tx.payee ?? ""}`.toLowerCase();
  return category.matchTerms.some((term) => term && text.includes(term.toLowerCase()));
}

export function parseMatchTerms(raw: unknown): string[] {
  return String(raw ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 10);
}

function bucketKeys(from: Date, until: Date, granularity: Granularity): string[] {
  const keys: string[] = [];
  const last = lagosYmd(new Date(until.getTime() - 1));
  let ymd = lagosYmd(from);
  if (granularity === "day") {
    while (ymd <= last && keys.length < 400) {
      keys.push(ymd);
      ymd = new Date(Date.parse(`${ymd}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    }
    return keys;
  }
  let [y, m] = ymd.split("-").map(Number) as [number, number];
  const lastMonth = last.slice(0, 7);
  while (keys.length < 36) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (key > lastMonth) break;
    keys.push(key);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return keys;
}

export function chooseGranularity(from: Date, until: Date): Granularity {
  return until.getTime() - from.getTime() <= 62 * 86_400_000 ? "day" : "month";
}

export function buildAnalytics(params: {
  rows: readonly LedgerRow[];
  customCategories: readonly CustomCategory[];
  from: Date;
  until: Date;
  granularity?: Granularity;
}): Analytics {
  const granularity = params.granularity ?? chooseGranularity(params.from, params.until);
  const rows = inRange(params.rows, params.from, params.until);
  const totals = netMoneyFlow(rows);

  const keys = bucketKeys(params.from, params.until, granularity);
  const buckets = new Map(keys.map((k) => [k, { moneyIn: 0, moneyOut: 0 }]));
  for (const tx of rows) {
    const d = at(tx);
    if (!d) continue;
    const ymd = lagosYmd(d);
    const bucket = buckets.get(granularity === "day" ? ymd : ymd.slice(0, 7));
    if (!bucket) continue;
    const f = flowOf(tx);
    bucket.moneyIn += f.moneyIn;
    bucket.moneyOut += f.moneyOut;
  }
  let running = 0;
  const series = keys.map((key) => {
    const b = buckets.get(key)!;
    const moneyIn = round2(b.moneyIn);
    const moneyOut = round2(Math.max(0, b.moneyOut));
    const net = round2(moneyIn - moneyOut);
    running = round2(running + net);
    return { key, moneyIn, moneyOut, net, cumulative: running };
  });

  const spent = totals.moneyOut;
  const categories = totals.categories.map((c) => ({
    key: c.key,
    label: c.label,
    total: c.total,
    count: c.count,
    share: spent > 0 ? round2((c.total / spent) * 100) : 0,
  }));

  const customCategories = params.customCategories.map((cat) => {
    const matched = rows.filter((tx) => matchesCustomCategory(tx, cat));
    return {
      id: cat.id,
      name: cat.name,
      spent: round2(matched.reduce((s, tx) => s + Math.abs(Number(tx.amount) || 0), 0)),
      count: matched.length,
      limit: cat.monthlyLimit,
    };
  });

  const topPayees = spendByMerchant(rows.map((tx) => ({ ...tx, counterparty: tx.payee ?? null })))
    .slice(0, 6)
    .map((r) => ({ name: r.label, total: round2(r.total), count: r.count }));

  return {
    from: lagosYmd(params.from),
    to: lagosYmd(new Date(params.until.getTime() - 1)),
    granularity,
    totals: {
      moneyIn: totals.moneyIn,
      moneyOut: totals.moneyOut,
      net: round2(totals.moneyIn - totals.moneyOut),
      transactionCount: totals.counted,
    },
    series,
    categories,
    customCategories,
    topPayees,
  };
}

export interface DrillRow {
  id: number;
  date: string;
  amount: number;
  direction: "in" | "out";
  label: string;
  description: string;
  payee: string | null;
}

/**
 * The transactions behind one figure on a chart: a category (`airtime`, `custom:3`), a single day or
 * month (`2026-10-14`, `2026-10`), or both. Newest first.
 */
export function drillDown(params: {
  rows: readonly LedgerRow[];
  customCategories: readonly CustomCategory[];
  from: Date;
  until: Date;
  category?: string | null;
  bucket?: string | null;
  limit?: number;
}): DrillRow[] {
  const custom = params.category?.startsWith("custom:")
    ? params.customCategories.find((c) => `custom:${c.id}` === params.category)
    : null;
  const out: DrillRow[] = [];
  for (const tx of inRange(params.rows, params.from, params.until)) {
    const f = flowOf(tx);
    if (f.moneyIn === 0 && f.moneyOut === 0) continue;
    const d = at(tx)!;
    const ymd = lagosYmd(d);
    if (params.bucket && !ymd.startsWith(params.bucket)) continue;
    if (params.category) {
      if (custom) {
        if (!matchesCustomCategory(tx, custom)) continue;
      } else {
        const cat = categorise(tx);
        const key = cat.flow === "refund" ? cat.offsets : cat.key;
        if (key !== params.category) continue;
      }
    }
    const cat = categorise(tx);
    out.push({
      id: tx.id,
      date: d.toISOString(),
      amount: round2(Math.abs(Number(tx.amount) || 0)),
      direction: f.moneyIn > 0 || f.moneyOut < 0 ? "in" : "out",
      label: cat.flow === "refund" ? "Refund" : categoryLabel(cat.key),
      description: String(tx.note ?? "").slice(0, 120),
      payee: tx.payee ?? null,
    });
  }
  out.sort((a, b) => b.date.localeCompare(a.date));
  return out.slice(0, params.limit ?? 100);
}
