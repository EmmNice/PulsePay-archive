import { sanitiseCounterparty } from "../ai/finContext.js";

export type MoneyFlow = "in" | "out" | "internal" | "refund";

export type CategoryKey =
  | "airtime"
  | "data"
  | "electricity"
  | "cable"
  | "subscriptions"
  | "transfers"
  | "fees"
  | "savings"
  | "card"
  | "income"
  | "other";

export interface Category {
  key: string;
  label: string;
  offsets?: string | null;
  flow: MoneyFlow;
}

export const INTERNAL_TRANSFER_TYPES: ReadonlySet<string> = new Set([
  "card_funding",
  "card_withdrawal",
  "vault_deposit",
  "vault_withdrawal",
  "vault_maturity",
  // The wallet legs of spending or restoring cashback: money moving between the customer's own balances.
  "cashback_redemption",
  "cashback_restore",
]);

export const CREDIT_TYPES: ReadonlySet<string> = new Set(["topup", "credit", "transfer_in"]);

export const SETTLED_TRANSACTION_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "complete",
  "success",
  "successful",
  "delivered",
  "settled",
]);

export const SETTLED_TRANSACTION_STATUS_LIST: readonly string[] = [
  ...SETTLED_TRANSACTION_STATUSES,
];

export function isSettled(tx: { status?: string | null }): boolean {
  return SETTLED_TRANSACTION_STATUSES.has(String(tx.status ?? "").trim().toLowerCase());
}

export const FEE_TYPES: ReadonlySet<string> = new Set([
  "card_maintenance_fee",
  "card_issuance_fee",
  "card_failed_txn_fee",
  "card_reversal_recovery",
  "card_fee_recovery",
  "vault_break_penalty",
  "kyc_lookup_fee",
  "utility_convenience_fee",
  "transfer_margin",
  "p2p_transfer_fee",
]);

const BY_TYPE: Readonly<Record<string, Category>> = {
  airtime: { key: "airtime", label: "Airtime", flow: "out" },
  data: { key: "data", label: "Data", flow: "out" },
  electricity: { key: "electricity", label: "Electricity", flow: "out" },
  cable: { key: "cable", label: "Cable TV", flow: "out" },
  subscription: { key: "subscriptions", label: "Subscriptions", flow: "out" },
  transfer_out: { key: "transfers", label: "Transfers", flow: "out" },
  bank_transfer: { key: "transfers", label: "Transfers", flow: "out" },
  transfer: { key: "transfers", label: "Transfers", flow: "out" },

  transfer_in: { key: "income", label: "Money in", flow: "in" },
  funding: { key: "income", label: "Money in", flow: "in" },
  topup: { key: "income", label: "Money in", flow: "in" },
  credit: { key: "income", label: "Money in", flow: "in" },
  bill_refund: { key: "fees", label: "Refunds", flow: "refund", offsets: null },
  card_issuance_refund: { key: "fees", label: "Refunds", flow: "refund", offsets: "fees" },
  reversal: { key: "fees", label: "Refunds", flow: "refund", offsets: null },

  card_maintenance_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  card_issuance_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  card_failed_txn_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  card_reversal_recovery: { key: "fees", label: "Fees and charges", flow: "out" },
  card_fee_recovery: { key: "fees", label: "Fees and charges", flow: "out" },
  kyc_lookup_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  p2p_transfer_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  utility_convenience_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  transfer_margin: { key: "fees", label: "Fees and charges", flow: "out" },
  vault_break_penalty: { key: "fees", label: "Fees and charges", flow: "out" },

  vault_deposit: { key: "savings", label: "Vault savings", flow: "internal" },
  vault_withdrawal: { key: "savings", label: "Vault savings", flow: "internal" },
  vault_maturity: { key: "savings", label: "Vault savings", flow: "internal" },
  card_funding: { key: "card", label: "Card funding", flow: "internal" },
  card_withdrawal: { key: "card", label: "Card funding", flow: "internal" },
};

export const BUDGETABLE_CATEGORIES: ReadonlyArray<{ key: CategoryKey; label: string }> = [
  { key: "transfers", label: "Transfers" },
  { key: "airtime", label: "Airtime" },
  { key: "data", label: "Data" },
  { key: "electricity", label: "Electricity" },
  { key: "cable", label: "Cable TV" },
  { key: "subscriptions", label: "Subscriptions" },
  { key: "fees", label: "Fees and charges" },
];

export function isBudgetableCategory(key: string): boolean {
  return BUDGETABLE_CATEGORIES.some((c) => c.key === key);
}

export function categoryLabel(key: string): string {
  const budgetable = BUDGETABLE_CATEGORIES.find((c) => c.key === key);
  if (budgetable) return budgetable.label;
  const fromTypes = Object.values(BY_TYPE).find((c) => c.key === key);
  if (fromTypes) return fromTypes.label;
  return humaniseType(key);
}

export function humaniseType(type: string | null | undefined): string {
  const raw = String(type ?? "").trim();
  if (!raw) return "Other";
  const known = BY_TYPE[raw];
  if (known) return known.label;
  const words = raw.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface ClassifiableTransaction {
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
}

export function categorise(tx: ClassifiableTransaction): Category {
  const type = String(tx.type ?? "").trim();
  const known = BY_TYPE[type];
  if (known) return known;

  const credit =
    String(tx.direction ?? "").toUpperCase() === "CREDIT" || CREDIT_TYPES.has(type);
  return credit
    ? { key: "income", label: "Money in", flow: "in" }
    : { key: type || "other", label: humaniseType(type), flow: "out" };
}

export function isCredit(tx: ClassifiableTransaction): boolean {
  return categorise(tx).flow === "in";
}

export function isInternal(tx: ClassifiableTransaction): boolean {
  return categorise(tx).flow === "internal";
}

const MERCHANT_PATTERNS: ReadonlyArray<{ key: CategoryKey; pattern: RegExp }> = [
  { key: "airtime", pattern: /^airtime\s+top-?up\s*\(([^)]+)\)/i },
  { key: "data", pattern: /^data\s+bundle\s*\(\s*([^)\s]+)/i },
  { key: "electricity", pattern: /^electricity\s+bill\s*\(([^)]+)\)/i },
  { key: "cable", pattern: /^(.{2,24}?)\s*\([^)]*\)\s*for\s+IUC:/i },
  { key: "subscriptions", pattern: /^paid\s+(.+?)\s+subscription\s*$/i },
  { key: "transfers", pattern: /^bank\s+transfer\s+to\s+([^(]+?)\s*\(/i },
  { key: "savings", pattern: /^(?:deposit\s+to\s+vault|vault\s+matured)\s*:\s*(.+?)\s*$/i },
];

export function extractMerchant(tx: ClassifiableTransaction): string | null {
  const note = String(tx.note ?? tx.transferNote ?? "").trim();
  if (!note) return null;

  const category = categorise(tx).key;
  for (const { key, pattern } of MERCHANT_PATTERNS) {
    if (key !== category) continue;
    const m = pattern.exec(note);
    if (!m) continue;
    const captured = m[1]!.trim();

    if (key === "savings") {
      return captured.length > 80 ? `${captured.slice(0, 80)}…` : captured;
    }

    const cleaned = sanitiseCounterparty(captured);
    if (!cleaned) continue;
    return cleaned;
  }
  return null;
}

export interface SpendRow {
  key: string;
  label: string;
  total: number;
  count: number;
}

export interface CategorisableTransaction extends ClassifiableTransaction {
  amount: unknown;
  status?: string | null;
  counterparty?: string | null;
  createdAt?: Date | string | null;
}

export function spendByCategory(txs: readonly CategorisableTransaction[]): SpendRow[] {
  const acc = new Map<string, SpendRow>();
  for (const tx of txs) {
    const cat = categorise(tx);
    if (cat.flow !== "out") continue;
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;
    const row = acc.get(cat.key) ?? { key: cat.key, label: cat.label, total: 0, count: 0 };
    row.total += amount;
    row.count += 1;
    acc.set(cat.key, row);
  }
  return [...acc.values()].sort((a, b) => b.total - a.total);
}

export function moneyDirection(tx: ClassifiableTransaction): "in" | "out" {
  const flow = categorise(tx).flow;
  if (flow === "in" || flow === "refund") return "in";
  if (flow === "internal") {
    return String(tx.direction ?? "").toUpperCase() === "CREDIT" ? "in" : "out";
  }
  return "out";
}

export interface MoneyFlowTotals {
  moneyIn: number;
  moneyOut: number;
  categories: SpendRow[];
  excluded: {
    unsettled: number;
    internal: number;
    refunds: number;
  };
  counted: number;
}

export function netMoneyFlow(txs: readonly CategorisableTransaction[]): MoneyFlowTotals {
  let moneyIn = 0;
  let moneyOut = 0;
  let counted = 0;
  const excluded = { unsettled: 0, internal: 0, refunds: 0 };
  const acc = new Map<string, SpendRow>();

  const rowFor = (key: string, label: string): SpendRow => {
    const existing = acc.get(key);
    if (existing) return existing;
    const created = { key, label, total: 0, count: 0 };
    acc.set(key, created);
    return created;
  };

  for (const tx of txs) {
    if (!isSettled(tx)) {
      excluded.unsettled += 1;
      continue;
    }

    const cat = categorise(tx);
    if (cat.flow === "internal") {
      excluded.internal += 1;
      continue;
    }

    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    if (cat.flow === "refund") {
      if (!cat.offsets) {
        excluded.refunds += 1;
        continue;
      }
      moneyOut -= amount;
      const row = rowFor(cat.offsets, categoryLabel(cat.offsets));
      row.total -= amount;
      row.count += 1;
      counted += 1;
      continue;
    }

    if (cat.flow === "in") {
      moneyIn += amount;
      counted += 1;
      continue;
    }

    moneyOut += amount;
    const row = rowFor(cat.key, cat.label);
    row.total += amount;
    row.count += 1;
    counted += 1;
  }

  return {
    moneyIn: Math.round(moneyIn * 100) / 100,
    moneyOut: Math.round(Math.max(0, moneyOut) * 100) / 100,
    categories: [...acc.values()]
      .map((row) => ({ ...row, total: Math.round(Math.max(0, row.total) * 100) / 100 }))
      .filter((row) => row.total > 0.005)
      .sort((a, b) => b.total - a.total),
    excluded,
    counted,
  };
}

export function spendByMerchant(txs: readonly CategorisableTransaction[]): SpendRow[] {
  const acc = new Map<string, SpendRow>();
  for (const tx of txs) {
    const cat = categorise(tx);
    if (cat.flow !== "out") continue;
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    const resolved = sanitiseCounterparty(tx.counterparty);
    const who = resolved || extractMerchant(tx);
    if (!who) continue;

    const key = who.toLowerCase();
    const row = acc.get(key) ?? { key, label: who, total: 0, count: 0 };
    row.total += amount;
    row.count += 1;
    acc.set(key, row);
  }
  return [...acc.values()].sort((a, b) => b.total - a.total);
}
