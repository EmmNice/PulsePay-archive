import {
  CARD_TX_TYPES,
  FILTERABLE_CATEGORIES,
  categoryLabel,
  classifyTransaction as classifyShared,
  historyTotals,
  humaniseType,
  isSettled,
  transactionTypeKey,
  type TxCategory,
  type TxClassification,
  type TxDirection,
} from '@workspace/money-rules';

/*
 * What a transaction IS — its label, category, direction, and whether it is a move between the
 * customer's own balances — is decided once, in @workspace/money-rules, and shared with web. This file
 * adds only what is mobile's own: Feather icon names, and the screen-level helpers built on top.
 */
export {
  CARD_TX_TYPES,
  FILTERABLE_CATEGORIES,
  categoryLabel,
  humaniseType,
  isSettled,
  type TxCategory,
  type TxDirection,
};

export interface TxMeta extends TxClassification {
  /** A Feather glyph name. */
  icon: string;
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

const TYPE_ICONS: Readonly<Record<string, string>> = {
  transfer_out: 'arrow-up-right',
  bank_transfer: 'send',
  transfer_in: 'arrow-down-left',
  credit: 'plus-circle',
  funding: 'plus-circle',
  topup: 'plus-circle',
  airtime: 'smartphone',
  data: 'wifi',
  electricity: 'zap',
  cable: 'tv',
  bill_refund: 'rotate-ccw',
  card_funding: 'credit-card',
  card_withdrawal: 'credit-card',
  card_maintenance_fee: 'credit-card',
  cashback_redemption: 'gift',
  cashback_restore: 'gift',
  card_issuance_fee: 'credit-card',
  card_creation_fee: 'credit-card',
  card_issuance_refund: 'credit-card',
  card_failed_txn_fee: 'credit-card',
  card_decline_fee: 'credit-card',
  card_fee_recovery: 'credit-card',
  card_spend: 'shopping-bag',
  broadband: 'globe',
  voucher_purchase: 'gift',
  voucher_refund: 'gift',
  gift_card: 'gift',
  referral_reward: 'gift',
  referral_bonus: 'gift',
  cashback: 'gift',
  interest: 'percent',
  vault_interest: 'percent',
  stamp_duty: 'file-text',
  inbound_fee: 'file-text',
  test_certification_funding: 'plus-circle',
  admin_credit: 'plus-circle',
  admin_debit: 'minus-circle',
  balance_adjustment: 'sliders',
  chargeback: 'rotate-ccw',
  vault_deposit: 'target',
  vault_withdrawal: 'target',
  vault_maturity: 'target',
  vault_break_penalty: 'file-text',
  subscription: 'repeat',
  kyc_lookup_fee: 'shield',
  p2p_transfer_fee: 'file-text',
  fee: 'file-text',
  reversal: 'rotate-ccw',
  debit: 'arrow-up-right',
};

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
  counterpartyIsPulsePay?: boolean | null;
  displayTitle?: string | null;
}

export function classifyTransaction(tx: RawTransaction, myWalletId?: number | null): TxMeta {
  const meta = classifyShared(tx, myWalletId);
  // A bank-rail row the server proved was PulsePay-to-PulsePay is drawn as the transfer it is.
  const peer = tx.counterpartyIsPulsePay === true && meta.category === 'transfer';
  const icon = peer
    ? (meta.direction === 'in' ? 'arrow-down-left' : 'arrow-up-right')
    : TYPE_ICONS[transactionTypeKey(tx)] ?? (meta.direction === 'in' ? 'arrow-down-left' : 'arrow-up-right');
  return { ...meta, icon };
}

export function txDirection(tx: RawTransaction, myWalletId?: number | null): TxDirection {
  return classifyShared(tx, myWalletId).direction;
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
  /** Every row in the list, settled or not — it is the list's length, not the totals' basis. */
  count: number;
}

/**
 * Spent / Received / Net for the history screen.
 *
 * This used to total every row in the list: a failed transfer counted as money spent, a pending one as
 * money gone, and moving savings into a vault or onto a card as spending. It now uses the shared
 * `historyTotals`, which counts only settled money that actually left or reached the customer.
 */
export function monthlySummary(txs: RawTransaction[], myWalletId?: number | null): MonthlySummary {
  const totals = historyTotals(txs, myWalletId);
  return { inflow: totals.moneyIn, outflow: totals.moneyOut, net: totals.net, count: txs.length };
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
    if (q && !matchesTransactionSearch(t, q, myWalletId)) return false;
    return true;
  });
}

/**
 * Whether a transaction matches what the customer typed.
 *
 * Searches what the customer can SEE on the row (the title, e.g. "Transfer to Dan Ola", the
 * counterparty name, the category and the amount) as well as notes and references. It used to
 * search only the type, notes and references, so typing a recipient's name found nothing.
 */
export function matchesTransactionSearch(t: RawTransaction, query: string, myWalletId?: number | null): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const amount = parseAmount(t.amount);
  const haystack = [
    txTitle(t, myWalletId),
    t.counterpartyName,
    categoryLabel(classifyTransaction(t, myWalletId).category),
    t.type,
    t.note,
    t.transferNote,
    t.walletTransactionReference,
    t.gatewayTransactionReference,
    Number.isFinite(amount) ? String(amount) : '',
    Number.isFinite(amount) ? amount.toLocaleString('en-NG') : '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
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
