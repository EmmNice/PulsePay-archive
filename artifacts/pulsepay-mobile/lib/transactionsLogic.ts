export type TxDirection = 'in' | 'out';

export type TxCategory =
  | 'transfer'
  | 'airtime'
  | 'data'
  | 'electricity'
  | 'cable'
  | 'cards'
  | 'savings'
  | 'subscription'
  | 'funding'
  | 'fees'
  | 'refund'
  | 'other';

export interface TxMeta {
  label: string;
  category: TxCategory;
  direction: TxDirection;
  icon: string;
  internal?: boolean;
}

const CATEGORY_LABELS: Record<TxCategory, string> = {
  transfer: 'Transfers',
  airtime: 'Airtime',
  data: 'Data',
  electricity: 'Electricity',
  cable: 'Cable TV',
  cards: 'Cards',
  savings: 'Pulse Vault',
  subscription: 'Subscriptions',
  funding: 'Money added',
  fees: 'Fees',
  refund: 'Refunds',
  other: 'Other',
};

export function categoryLabel(category: TxCategory): string {
  return CATEGORY_LABELS[category];
}

export type CategoryTone = 'primary' | 'success' | 'warning' | 'muted';

export interface CategoryVisual {
  icon: string;
  tone: CategoryTone;
}

const CATEGORY_VISUALS: Record<TxCategory, CategoryVisual> = {
  airtime: { icon: 'smartphone', tone: 'primary' },
  data: { icon: 'wifi', tone: 'primary' },
  electricity: { icon: 'zap', tone: 'warning' },
  cable: { icon: 'tv', tone: 'primary' },
  subscription: { icon: 'repeat', tone: 'primary' },
  cards: { icon: 'credit-card', tone: 'primary' },
  transfer: { icon: 'send', tone: 'primary' },
  savings: { icon: 'target', tone: 'success' },
  funding: { icon: 'plus-circle', tone: 'success' },
  refund: { icon: 'rotate-ccw', tone: 'success' },
  fees: { icon: 'file-text', tone: 'warning' },
  other: { icon: 'more-horizontal', tone: 'muted' },
};

const SERVER_CATEGORY_ALIASES: Readonly<Record<string, TxCategory>> = {
  subscriptions: 'subscription',
  transfers: 'transfer',
  card: 'cards',
  income: 'funding',
};

export function categoryVisual(category: TxCategory | string): CategoryVisual {
  const aliased = SERVER_CATEGORY_ALIASES[category as string] ?? (category as TxCategory);
  return CATEGORY_VISUALS[aliased] ?? CATEGORY_VISUALS.other;
}

export function formatPercentage(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export const SERVER_CATEGORY_KEYS: readonly string[] = [
  'airtime', 'data', 'electricity', 'cable', 'subscriptions',
  'transfers', 'fees', 'income', 'savings', 'card',
];

export const FILTERABLE_CATEGORIES: TxCategory[] = [
  'transfer',
  'funding',
  'airtime',
  'data',
  'electricity',
  'cable',
  'cards',
  'savings',
  'subscription',
  'fees',
  'refund',
  'other',
];

const TX_META: Record<string, TxMeta> = {
  transfer_out: { label: 'Transfer sent', category: 'transfer', direction: 'out', icon: 'arrow-up-right' },
  bank_transfer: { label: 'Bank transfer', category: 'transfer', direction: 'out', icon: 'send' },

  transfer_in: { label: 'Transfer received', category: 'transfer', direction: 'in', icon: 'arrow-down-left' },
  credit: { label: 'Money added', category: 'funding', direction: 'in', icon: 'plus-circle' },
  funding: { label: 'Money added', category: 'funding', direction: 'in', icon: 'plus-circle' },
  topup: { label: 'Money added', category: 'funding', direction: 'in', icon: 'plus-circle' },

  airtime: { label: 'Airtime', category: 'airtime', direction: 'out', icon: 'smartphone' },
  data: { label: 'Data bundle', category: 'data', direction: 'out', icon: 'wifi' },
  electricity: { label: 'Electricity', category: 'electricity', direction: 'out', icon: 'zap' },
  cable: { label: 'Cable TV', category: 'cable', direction: 'out', icon: 'tv' },
  bill_refund: { label: 'Bill refund', category: 'refund', direction: 'in', icon: 'rotate-ccw' },

  card_funding: { label: 'Card funded', category: 'cards', direction: 'out', icon: 'credit-card', internal: true },
  card_withdrawal: { label: 'Card withdrawal', category: 'cards', direction: 'in', icon: 'credit-card', internal: true },
  card_maintenance_fee: { label: 'Card fee', category: 'fees', direction: 'out', icon: 'file-text' },

  vault_deposit: { label: 'Vault deposit', category: 'savings', direction: 'out', icon: 'target', internal: true },
  vault_withdrawal: { label: 'Vault withdrawal', category: 'savings', direction: 'in', icon: 'target', internal: true },
  vault_maturity: { label: 'Vault matured', category: 'savings', direction: 'in', icon: 'target', internal: true },
  vault_break_penalty: { label: 'Early withdrawal fee', category: 'fees', direction: 'out', icon: 'file-text' },

  subscription: { label: 'Subscription', category: 'subscription', direction: 'out', icon: 'repeat' },
  kyc_lookup_fee: { label: 'Verification fee', category: 'fees', direction: 'out', icon: 'shield' },
  fee: { label: 'Fee', category: 'fees', direction: 'out', icon: 'file-text' },
  reversal: { label: 'Reversal', category: 'refund', direction: 'in', icon: 'rotate-ccw' },
  debit: { label: 'Debit', category: 'other', direction: 'out', icon: 'arrow-up-right' },
};

const FALLBACK_OUT: TxMeta = { label: 'Debit', category: 'other', direction: 'out', icon: 'arrow-up-right' };
const FALLBACK_IN: TxMeta = { label: 'Credit', category: 'other', direction: 'in', icon: 'arrow-down-left' };

export const CARD_TX_TYPES = ['card_funding', 'card_withdrawal', 'card_maintenance_fee'] as const;

export interface RawTransaction {
  id?: number;
  type?: string | null;
  direction?: string | null;
  amount?: string | number | null;
  status?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
  createdAt?: string | Date | null;
  note?: string | null;
  transferNote?: string | null;
  walletTransactionReference?: string | null;
  gatewayTransactionReference?: string | null;
  customerReference?: string | null;
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyAccountNumber?: string | null;
  displayTitle?: string | null;
}

export function classifyTransaction(tx: RawTransaction, myWalletId?: number | null): TxMeta {
  const key = String(tx.type ?? '').trim().toLowerCase();
  const mapped = TX_META[key];
  if (mapped) return mapped;

  const dir = String(tx.direction ?? '').trim().toUpperCase();
  if (dir === 'CREDIT') return { ...FALLBACK_IN, label: humaniseType(tx.type) };
  if (dir === 'DEBIT') return { ...FALLBACK_OUT, label: humaniseType(tx.type) };

  if (myWalletId != null && tx.toWalletId === myWalletId && tx.fromWalletId !== myWalletId) {
    return { ...FALLBACK_IN, label: humaniseType(tx.type) };
  }
  return { ...FALLBACK_OUT, label: humaniseType(tx.type) };
}

export function humaniseType(type: unknown): string {
  const s = String(type ?? '').replace(/[_-]+/g, ' ').trim();
  if (!s) return 'Transaction';
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export function txDirection(tx: RawTransaction, myWalletId?: number | null): TxDirection {
  return classifyTransaction(tx, myWalletId).direction;
}

export function isSettled(tx: RawTransaction): boolean {
  const s = String(tx.status ?? '').trim().toLowerCase();
  return s === 'completed' || s === 'success' || s === 'successful' || s === 'delivered';
}

export function parseAmount(amount: string | number | null | undefined): number {
  const v = typeof amount === 'string' ? parseFloat(amount) : amount ?? 0;
  return Number.isFinite(v as number) ? (v as number) : 0;
}

export type StatusTone = 'success' | 'pending' | 'destructive' | 'muted';

export function statusPresentation(status: string | null | undefined): {
  label: string;
  tone: StatusTone;
} {
  const s = String(status ?? '').trim().toLowerCase();
  switch (s) {
    case 'completed':
    case 'success':
    case 'successful':
    case 'delivered':
      return { label: 'Completed', tone: 'success' };
    case 'pending':
    case 'processing':
      return { label: 'Pending', tone: 'pending' };
    case 'failed':
    case 'reversed':
      return { label: s === 'reversed' ? 'Reversed' : 'Failed', tone: 'destructive' };
    case 'refunded':
      return { label: 'Refunded', tone: 'success' };
    default:
      return { label: s ? humaniseType(s) : 'Unknown', tone: 'muted' };
  }
}

export interface TimelineStep {
  label: string;
  done: boolean;
  active?: boolean;
}

export function transactionTimeline(status: string | null | undefined): TimelineStep[] {
  const s = String(status ?? '').trim().toLowerCase();

  const failed = s === 'failed' || s === 'reversed';
  const atProvider = s === 'processing';
  const settled =
    s === 'completed' || s === 'success' || s === 'successful' || s === 'delivered' ||
    s === 'refunded' || failed;

  return [
    { label: 'Created', done: true },
    {
      label: 'Processing',
      done: atProvider || settled,
      active: atProvider,
    },
    {
      label: failed ? 'Failed' : s === 'refunded' ? 'Refunded' : 'Completed',
      done: settled,
    },
  ];
}

export interface MonthlySummary {
  inflow: number;
  outflow: number;
  net: number;
  count: number;
}

export function monthlySummary(txs: RawTransaction[], myWalletId?: number | null): MonthlySummary {
  let inflow = 0;
  let outflow = 0;
  for (const tx of txs) {
    const amt = Math.abs(parseAmount(tx.amount));
    if (txDirection(tx, myWalletId) === 'in') inflow += amt;
    else outflow += amt;
  }
  const r = (n: number) => Math.round(n * 100) / 100;
  return { inflow: r(inflow), outflow: r(outflow), net: r(inflow - outflow), count: txs.length };
}

export interface TxFilter {
  month?: number;
  year?: number;
  type?: string;
  category?: TxCategory | 'all';
  search?: string;
  myWalletId?: number | null;
}

export function filterTransactions<T extends RawTransaction>(txs: T[], filter: TxFilter): T[] {
  const { month, year, type, category, search, myWalletId } = filter;
  const hasPeriod = month != null && year != null;
  const q = (search ?? '').trim().toLowerCase();

  return txs.filter((t) => {
    if (hasPeriod) {
      const d = t.createdAt ? new Date(t.createdAt) : null;
      if (!d || Number.isNaN(d.getTime())) return false;
      if (d.getMonth() !== month || d.getFullYear() !== year) return false;
    }
    if (type && type !== 'all' && String(t.type ?? '') !== type) return false;
    if (category && category !== 'all' && classifyTransaction(t, myWalletId).category !== category) {
      return false;
    }
    if (q) {
      const haystack = [t.type, t.note, t.transferNote, t.walletTransactionReference, t.gatewayTransactionReference]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

export function groupByDay<T extends RawTransaction>(txs: T[]): { key: string; rows: T[] }[] {
  const buckets = new Map<string, T[]>();
  for (const tx of txs) {
    const d = tx.createdAt ? new Date(tx.createdAt) : null;
    const key = d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : 'unknown';
    const list = buckets.get(key);
    if (list) list.push(tx);
    else buckets.set(key, [tx]);
  }
  return [...buckets.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([key, rows]) => ({ key, rows }));
}

export function txNarration(tx: RawTransaction): string | null {
  const note = (tx.transferNote || tx.displayTitle || tx.note || '').trim();
  return note || null;
}

export function txTitle(tx: RawTransaction, myWalletId?: number | null): string {
  const meta = classifyTransaction(tx, myWalletId);
  const name = String(tx.counterpartyName ?? '').trim();

  if (name && meta.category === 'transfer') {
    return meta.direction === 'in' ? `Transfer from ${name}` : `Transfer to ${name}`;
  }
  if (name) return name;
  return meta.label;
}

export function txSubtitle(tx: RawTransaction, formattedDate: string, myWalletId?: number | null): string {
  const meta = classifyTransaction(tx, myWalletId);
  const tag = categoryLabel(meta.category);
  return tag ? `${formattedDate} · ${tag}` : formattedDate;
}

export function txDescription(tx: RawTransaction, myWalletId?: number | null): string {
  return txNarration(tx) ?? classifyTransaction(tx, myWalletId).label;
}

export interface MoneySummary {
  moneyIn: number;
  moneyOut: number;
  net: number;
  unsettledCount: number;
  internalCount: number;
}

export function summariseMoney(txs: RawTransaction[], myWalletId?: number | null): MoneySummary {
  let moneyIn = 0;
  let moneyOut = 0;
  let unsettledCount = 0;
  let internalCount = 0;

  for (const tx of txs) {
    if (!isSettled(tx)) {
      unsettledCount++;
      continue;
    }
    const meta = classifyTransaction(tx, myWalletId);
    if (meta.internal) {
      internalCount++;
      continue;
    }
    const amt = Math.abs(parseAmount(tx.amount));
    if (meta.direction === 'in') moneyIn += amt;
    else moneyOut += amt;
  }

  const r = (n: number) => Math.round(n * 100) / 100;
  return {
    moneyIn: r(moneyIn),
    moneyOut: r(moneyOut),
    net: r(moneyIn - moneyOut),
    unsettledCount,
    internalCount,
  };
}

export interface CategorySpend {
  category: TxCategory;
  label: string;
  total: number;
  count: number;
  percent: number;
}

export function spendByCategory(txs: RawTransaction[], myWalletId?: number | null): CategorySpend[] {
  const buckets = new Map<TxCategory, { total: number; count: number }>();

  for (const tx of txs) {
    if (!isSettled(tx)) continue;
    const meta = classifyTransaction(tx, myWalletId);
    if (meta.internal || meta.direction !== 'out') continue;
    const amt = Math.abs(parseAmount(tx.amount));
    const existing = buckets.get(meta.category) ?? { total: 0, count: 0 };
    buckets.set(meta.category, { total: existing.total + amt, count: existing.count + 1 });
  }

  const grand = Array.from(buckets.values()).reduce((acc, b) => acc + b.total, 0);

  return Array.from(buckets.entries())
    .map(([category, b]) => ({
      category,
      label: categoryLabel(category),
      total: Math.round(b.total * 100) / 100,
      count: b.count,
      percent: grand > 0 ? Math.round((b.total / grand) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.total - a.total);
}
