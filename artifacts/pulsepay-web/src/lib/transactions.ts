import type { ComponentType } from "react";

import {
  ArrowDownLeft,
  ArrowUpRight,
  Banknote,
  CreditCard,
  Landmark,
  PiggyBank,
  Receipt,
  RefreshCw,
  Repeat,
  ShieldCheck,
  Smartphone,
  Tv,
  Undo2,
  Wifi,
  Zap,
} from "lucide-react";

export type TxDirection = "in" | "out";

export type TxCategory =
  | "transfer"
  | "airtime"
  | "data"
  | "electricity"
  | "cable"
  | "cards"
  | "savings"
  | "subscription"
  | "funding"
  | "fees"
  | "refund"
  | "other";

export type TxMeta = {
  label: string;
  category: TxCategory;
  direction: TxDirection;
  icon: ComponentType<{ className?: string }>;
  internal?: boolean;
};

const CATEGORY_LABELS: Record<TxCategory, string> = {
  transfer: "Transfers",
  airtime: "Airtime",
  data: "Data",
  electricity: "Electricity",
  cable: "Cable TV",
  cards: "Cards",
  savings: "Pulse Vault",
  subscription: "Subscriptions",
  funding: "Money added",
  fees: "Fees",
  refund: "Refunds",
  other: "Other",
};

export function categoryLabel(category: TxCategory): string {
  return CATEGORY_LABELS[category];
}

export const FILTERABLE_CATEGORIES: TxCategory[] = [
  "transfer",
  "funding",
  "airtime",
  "data",
  "electricity",
  "cable",
  "cards",
  "savings",
  "subscription",
  "fees",
  "refund",
  "other",
];

const TX_META: Record<string, TxMeta> = {
  transfer_out: { label: "Transfer sent", category: "transfer", direction: "out", icon: ArrowUpRight },
  bank_transfer: { label: "Bank transfer", category: "transfer", direction: "out", icon: Landmark },

  transfer_in: { label: "Transfer received", category: "transfer", direction: "in", icon: ArrowDownLeft },
  credit: { label: "Money added", category: "funding", direction: "in", icon: Banknote },
  funding: { label: "Money added", category: "funding", direction: "in", icon: Banknote },
  topup: { label: "Money added", category: "funding", direction: "in", icon: Banknote },

  airtime: { label: "Airtime", category: "airtime", direction: "out", icon: Smartphone },
  data: { label: "Data bundle", category: "data", direction: "out", icon: Wifi },
  electricity: { label: "Electricity", category: "electricity", direction: "out", icon: Zap },
  cable: { label: "Cable TV", category: "cable", direction: "out", icon: Tv },
  bill_refund: { label: "Bill refund", category: "refund", direction: "in", icon: Undo2 },

  card_funding: { label: "Card funded", category: "cards", direction: "out", icon: CreditCard, internal: true },
  card_withdrawal: { label: "Card withdrawal", category: "cards", direction: "in", icon: CreditCard, internal: true },
  card_maintenance_fee: { label: "Card fee", category: "fees", direction: "out", icon: Receipt },

  vault_deposit: { label: "Vault deposit", category: "savings", direction: "out", icon: PiggyBank, internal: true },
  vault_withdrawal: { label: "Vault withdrawal", category: "savings", direction: "in", icon: PiggyBank, internal: true },
  vault_maturity: { label: "Vault matured", category: "savings", direction: "in", icon: PiggyBank, internal: true },
  vault_break_penalty: { label: "Early withdrawal fee", category: "fees", direction: "out", icon: Receipt },

  subscription: { label: "Subscription", category: "subscription", direction: "out", icon: Repeat },
  kyc_lookup_fee: { label: "Verification fee", category: "fees", direction: "out", icon: ShieldCheck },
  fee: { label: "Fee", category: "fees", direction: "out", icon: Receipt },
  reversal: { label: "Reversal", category: "refund", direction: "in", icon: RefreshCw },
  debit: { label: "Debit", category: "other", direction: "out", icon: ArrowUpRight },
};

const FALLBACK_OUT: TxMeta = { label: "Debit", category: "other", direction: "out", icon: ArrowUpRight };
const FALLBACK_IN: TxMeta = { label: "Credit", category: "other", direction: "in", icon: ArrowDownLeft };

export const CARD_TX_TYPES = ["card_funding", "card_withdrawal", "card_maintenance_fee"] as const;

export type RawTransaction = {
  type?: string | null;
  direction?: string | null;
  amount?: string | number | null;
  status?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
  createdAt?: string | Date | null;
  note?: string | null;
};

export function classifyTransaction(tx: RawTransaction, myWalletId?: number | null): TxMeta {
  const key = String(tx.type ?? "").trim().toLowerCase();
  const mapped = TX_META[key];
  if (mapped) return mapped;

  const dir = String(tx.direction ?? "").trim().toUpperCase();
  if (dir === "CREDIT") return { ...FALLBACK_IN, label: humaniseType(tx.type) };
  if (dir === "DEBIT") return { ...FALLBACK_OUT, label: humaniseType(tx.type) };

  if (myWalletId != null && tx.toWalletId === myWalletId && tx.fromWalletId !== myWalletId) {
    return { ...FALLBACK_IN, label: humaniseType(tx.type) };
  }
  return { ...FALLBACK_OUT, label: humaniseType(tx.type) };
}

function humaniseType(type: unknown): string {
  const s = String(type ?? "").replace(/[_-]+/g, " ").trim();
  if (!s) return "Transaction";
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export function txDirection(tx: RawTransaction, myWalletId?: number | null): TxDirection {
  return classifyTransaction(tx, myWalletId).direction;
}

export function isSettled(tx: RawTransaction): boolean {
  const s = String(tx.status ?? "").trim().toLowerCase();
  return s === "completed" || s === "success" || s === "successful" || s === "delivered";
}

export type MoneySummary = {
  moneyIn: number;
  moneyOut: number;
  net: number;
  countedRows: number;
  internalRows: number;
  unsettledRows: number;
};

export function summariseMoney(
  txs: RawTransaction[],
  myWalletId?: number | null,
): MoneySummary {
  let moneyIn = 0;
  let moneyOut = 0;
  let countedRows = 0;
  let internalRows = 0;
  let unsettledRows = 0;

  for (const tx of txs) {
    if (!isSettled(tx)) {
      unsettledRows++;
      continue;
    }
    const meta = classifyTransaction(tx, myWalletId);
    if (meta.internal) {
      internalRows++;
      continue;
    }
    const amount = Math.abs(Number(tx.amount ?? 0));
    if (!Number.isFinite(amount)) continue;
    if (meta.direction === "in") moneyIn += amount;
    else moneyOut += amount;
    countedRows++;
  }

  const r = (n: number) => Math.round(n * 100) / 100;
  return {
    moneyIn: r(moneyIn),
    moneyOut: r(moneyOut),
    net: r(moneyIn - moneyOut),
    countedRows,
    internalRows,
    unsettledRows,
  };
}

export function spendByCategory(
  txs: RawTransaction[],
  myWalletId?: number | null,
): { category: TxCategory; label: string; total: number; count: number }[] {
  const acc = new Map<TxCategory, { total: number; count: number }>();
  for (const tx of txs) {
    if (!isSettled(tx)) continue;
    const meta = classifyTransaction(tx, myWalletId);
    if (meta.internal || meta.direction !== "out") continue;
    const amount = Math.abs(Number(tx.amount ?? 0));
    if (!Number.isFinite(amount)) continue;
    const cur = acc.get(meta.category) ?? { total: 0, count: 0 };
    acc.set(meta.category, { total: cur.total + amount, count: cur.count + 1 });
  }
  return [...acc.entries()]
    .map(([category, v]) => ({
      category,
      label: CATEGORY_LABELS[category],
      total: Math.round(v.total * 100) / 100,
      count: v.count,
    }))
    .sort((a, b) => b.total - a.total);
}

export function groupByDay<T extends RawTransaction>(txs: T[]): { key: string; rows: T[] }[] {
  const buckets = new Map<string, T[]>();
  for (const tx of txs) {
    const d = tx.createdAt ? new Date(tx.createdAt) : null;
    const key = d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : "unknown";
    const list = buckets.get(key);
    if (list) list.push(tx);
    else buckets.set(key, [tx]);
  }
  return [...buckets.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([key, rows]) => ({ key, rows }));
}
