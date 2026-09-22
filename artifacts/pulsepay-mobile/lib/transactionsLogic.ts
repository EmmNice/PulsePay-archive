/**
 * Transaction taxonomy and presentation logic — pure, no React Native imports,
 * so it can be unit-tested under Vitest without a device or a renderer.
 *
 * This is a direct port of the web customer app's `lib/transactions.ts`
 * (artifacts/pulsepay-web/src/lib/transactions.ts) so the two apps classify,
 * label and total transactions identically. The one deliberate difference: the
 * web version carries a lucide component in `icon`, which cannot live in a pure
 * module here — importing `@expo/vector-icons` would pull React Native in. The
 * icon is therefore a Feather glyph NAME (a string) and the screen resolves it
 * against `Feather.glyphMap`. Every name below is a real Feather glyph.
 *
 * The `type` values are the ones the backend ACTUALLY writes — collected from
 * the `debitWallet` / `creditWallet` call sites and the direct
 * `insert(transactions)` sites in the api-server. Unknown types fall back to the
 * `direction` column, then to a wallet-id comparison. Nothing here is invented.
 */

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
  /** Feather glyph name, resolved against `Feather.glyphMap` at the call site. */
  icon: string;
  /**
   * True when money moves between the customer's own pots (wallet↔card,
   * wallet↔vault). Shown in the feed but excluded from money-in / money-out,
   * because counting them would overstate both sides of the customer's cash flow.
   */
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

/**
 * The glyph and colour tone for a spending category.
 *
 * ## Why this is separate from `TX_META`
 *
 * `TX_META` is keyed by the backend's transaction TYPE — there are more types than
 * categories, several map onto one category, and its icons are chosen to describe the
 * individual movement ("arrow-up-right" for an outbound transfer). A category row in the
 * spending breakdown is a different thing: it names a KIND of spending, so it wants the
 * noun's icon, not the direction's. Reading a category's icon out of `TX_META` would mean
 * picking whichever type happened to be first and inheriting a directional arrow for a
 * category heading.
 *
 * ## Why a tone rather than one accent for all
 *
 * Twelve identical coral circles in a list are decoration — they add visual weight without
 * adding information, which is worse than no icon at all. A stable tone per category means
 * the row is identifiable before the label is read, and because the tone is a token name
 * rather than a hex it stays legible on both themes.
 *
 * `tone` deliberately names a role in the palette, not a colour. The screen resolves it,
 * so this module has no dependency on `useColors` and stays pure and testable.
 */
export type CategoryTone = 'primary' | 'success' | 'warning' | 'muted';

export interface CategoryVisual {
  /** Feather glyph name, resolved against `Feather.glyphMap` at the call site. */
  icon: string;
  tone: CategoryTone;
}

const CATEGORY_VISUALS: Record<TxCategory, CategoryVisual> = {
  // The nouns. Same glyphs the bill screens and the home quick actions use, so a
  // customer meets one icon per service across the whole app.
  airtime: { icon: 'smartphone', tone: 'primary' },
  data: { icon: 'wifi', tone: 'primary' },
  electricity: { icon: 'zap', tone: 'warning' },
  cable: { icon: 'tv', tone: 'primary' },
  subscription: { icon: 'repeat', tone: 'primary' },
  cards: { icon: 'credit-card', tone: 'primary' },
  transfer: { icon: 'send', tone: 'primary' },
  savings: { icon: 'target', tone: 'success' },
  // Money coming back or in — success, because neither is a cost to the customer even
  // though both appear in a spending view's sibling sections.
  funding: { icon: 'plus-circle', tone: 'success' },
  refund: { icon: 'rotate-ccw', tone: 'success' },
  // Fees are a cost the customer did not choose, so they are marked, not blended in.
  fees: { icon: 'file-text', tone: 'warning' },
  other: { icon: 'more-horizontal', tone: 'muted' },
};

/**
 * The SERVER's category keys, which are not all the same words as this file's.
 * ─────────────────────────────────────────────────────────────────────────────
 * `fin/categorise.ts` emits `CategoryKey` — and four of its values have no entry above:
 *
 *   subscriptions  (plural)   vs  subscription
 *   transfers      (plural)   vs  transfer
 *   card                      vs  cards
 *   income                    vs  funding
 *
 * `categoryVisual` falls back to `other` for anything it does not know, so those four
 * rendered the muted `more-horizontal` "…" glyph. That is the Subscriptions row in the Money
 * tab showing a grey ellipsis while Airtime, Data and Fees showed real icons — the three that
 * happened to spell their keys identically on both sides.
 *
 * Aliased here rather than renaming either vocabulary. The server's keys are in API responses
 * and in Fin's budget records; this file's keys are in the transactions list, its tests and the
 * budget UI. Renaming either is a migration for a cosmetic bug, and an alias map is the whole
 * fix — it also means a key the server adds tomorrow degrades to `other` exactly as before
 * instead of crashing.
 */
const SERVER_CATEGORY_ALIASES: Readonly<Record<string, TxCategory>> = {
  subscriptions: 'subscription',
  transfers: 'transfer',
  card: 'cards',
  income: 'funding',
};

/**
 * Icon and tone for a category.
 *
 * Total: an unrecognised category — one the backend adds before the app is updated — falls
 * back to the `other` visual rather than returning undefined. The return value goes
 * straight into `<Feather name={…}>`, which silently draws nothing for a bad key, so an
 * absent entry would show as a blank gap that looks like a broken image.
 */
export function categoryVisual(category: TxCategory | string): CategoryVisual {
  const aliased = SERVER_CATEGORY_ALIASES[category as string] ?? (category as TxCategory);
  return CATEGORY_VISUALS[aliased] ?? CATEGORY_VISUALS.other;
}

/**
 * Every category key the server can send in a spending breakdown.
 *
 * Exported so a test can assert each one resolves to a real icon rather than the `other`
 * fallback. That assertion is the point: the bug this fixes was invisible to TypeScript —
 * `categoryVisual` takes a `string`, so a key it did not know was a silent grey ellipsis
 * rather than a compile error.
 */
/**
 * A one-decimal percentage, with a bare integer left bare.
 *
 * The server now sends one decimal place so the rows stop visibly failing to add up — the
 * screenshot that prompted this showed 73 + 15 + 10 + 3 = 101%. But rendering every value at
 * one decimal means a category that genuinely is a tenth of spending reads "10.0%", which is
 * noisier than the problem it solves. So the decimal appears only when it carries information.
 */
export function formatPercentage(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export const SERVER_CATEGORY_KEYS: readonly string[] = [
  'airtime', 'data', 'electricity', 'cable', 'subscriptions',
  'transfers', 'fees', 'income', 'savings', 'card',
];

/** Every category a customer can filter by, in presentation order. */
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
  /* --- outbound transfers --- */
  transfer_out: { label: 'Transfer sent', category: 'transfer', direction: 'out', icon: 'arrow-up-right' },
  bank_transfer: { label: 'Bank transfer', category: 'transfer', direction: 'out', icon: 'send' },

  /* --- inbound --- */
  transfer_in: { label: 'Transfer received', category: 'transfer', direction: 'in', icon: 'arrow-down-left' },
  credit: { label: 'Money added', category: 'funding', direction: 'in', icon: 'plus-circle' },
  funding: { label: 'Money added', category: 'funding', direction: 'in', icon: 'plus-circle' },
  topup: { label: 'Money added', category: 'funding', direction: 'in', icon: 'plus-circle' },

  /* --- bills --- */
  airtime: { label: 'Airtime', category: 'airtime', direction: 'out', icon: 'smartphone' },
  data: { label: 'Data bundle', category: 'data', direction: 'out', icon: 'wifi' },
  electricity: { label: 'Electricity', category: 'electricity', direction: 'out', icon: 'zap' },
  cable: { label: 'Cable TV', category: 'cable', direction: 'out', icon: 'tv' },
  bill_refund: { label: 'Bill refund', category: 'refund', direction: 'in', icon: 'rotate-ccw' },

  /* --- cards: wallet <-> card is an internal move between the customer's own
         pots, not income or spending --- */
  card_funding: { label: 'Card funded', category: 'cards', direction: 'out', icon: 'credit-card', internal: true },
  card_withdrawal: { label: 'Card withdrawal', category: 'cards', direction: 'in', icon: 'credit-card', internal: true },
  card_maintenance_fee: { label: 'Card fee', category: 'fees', direction: 'out', icon: 'file-text' },

  /* --- Pulse Vault: also an internal move --- */
  vault_deposit: { label: 'Vault deposit', category: 'savings', direction: 'out', icon: 'target', internal: true },
  vault_withdrawal: { label: 'Vault withdrawal', category: 'savings', direction: 'in', icon: 'target', internal: true },
  vault_maturity: { label: 'Vault matured', category: 'savings', direction: 'in', icon: 'target', internal: true },
  vault_break_penalty: { label: 'Early withdrawal fee', category: 'fees', direction: 'out', icon: 'file-text' },

  /* --- other --- */
  subscription: { label: 'Subscription', category: 'subscription', direction: 'out', icon: 'repeat' },
  kyc_lookup_fee: { label: 'Verification fee', category: 'fees', direction: 'out', icon: 'shield' },
  fee: { label: 'Fee', category: 'fees', direction: 'out', icon: 'file-text' },
  reversal: { label: 'Reversal', category: 'refund', direction: 'in', icon: 'rotate-ccw' },
  debit: { label: 'Debit', category: 'other', direction: 'out', icon: 'arrow-up-right' },
};

const FALLBACK_OUT: TxMeta = { label: 'Debit', category: 'other', direction: 'out', icon: 'arrow-up-right' };
const FALLBACK_IN: TxMeta = { label: 'Credit', category: 'other', direction: 'in', icon: 'arrow-down-left' };

/** Card-domain transaction types, kept out of the wallet activity feed. */
export const CARD_TX_TYPES = ['card_funding', 'card_withdrawal', 'card_maintenance_fee'] as const;

/** Minimal shape this module needs. Extra fields on the row are ignored. */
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
  /**
   * The reference to SHOW, decided by the server in `withCounterparties`.
   *
   * Present on every row from a current server. Preferred over the two columns above because a
   * customer has to be able to read it out: `walletTransactionReference` is a UUID, and the
   * gateway reference is absent on anything that never touched a provider. Optional so an older
   * response still renders.
   */
  customerReference?: string | null;
  /**
   * The person or account on the other side, resolved by the server.
   *
   * Absent on rows that have no counterparty (an airtime purchase), and on rows where one exists but
   * could not be named (a closed account). Both cases fall back to the type label, never to a blank.
   */
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyAccountNumber?: string | null;
  /**
   * `note`, cleaned for a human by the server on READ.
   *
   * Cable and electricity rows were noted with machine text — "DStv DStv Padi", or
   * "DSTV (dstv-padi-n4-400) for IUC: 2488624255". `withCounterparties` now attaches a cleaned
   * title alongside the raw note (which stays, because it is the audit text).
   *
   * Present only when it DIFFERS from the note, and optional besides: an app build outlives a
   * server rollback, so every read of this must fall back to `note` rather than render "undefined".
   */
  displayTitle?: string | null;
}

/**
 * Resolve a raw transaction row into its presentation metadata.
 *
 * Resolution order, most to least trustworthy:
 *   1. the type map, which also carries the category and label
 *   2. the `direction` column
 *   3. which side of the row this wallet sits on
 */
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

/** Only settled money counts towards totals. */
export function isSettled(tx: RawTransaction): boolean {
  const s = String(tx.status ?? '').trim().toLowerCase();
  return s === 'completed' || s === 'success' || s === 'successful' || s === 'delivered';
}

/** Safe numeric parse of the string/number `amount` column. */
export function parseAmount(amount: string | number | null | undefined): number {
  const v = typeof amount === 'string' ? parseFloat(amount) : amount ?? 0;
  return Number.isFinite(v as number) ? (v as number) : 0;
}

export type StatusTone = 'success' | 'pending' | 'destructive' | 'muted';

/** Human status label + a palette tone key, shared by the list and detail. */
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
  /** The step currently in progress — drawn differently from a finished one. */
  active?: boolean;
}

/**
 * The three-step progress strip on the transaction detail screen.
 *
 * ## The bug this replaces
 *
 * The screen computed its own steps from the TONE:
 *
 *     { label: 'Processing', done: status.tone !== 'pending' }
 *
 * `statusPresentation` maps BOTH `pending` and `processing` to tone `'pending'`,
 * so a transaction whose status is literally `processing` rendered "Processing"
 * as not-started. The badge said Pending, the strip said nothing had begun, and a
 * customer looking at a real in-flight airtime purchase saw a transaction that
 * appeared stuck at "Created" and untouched.
 *
 * They are genuinely different states and the strip is the one place that has to
 * tell them apart: `pending` is "we have it, not yet sent to the provider";
 * `processing` is "the provider has it and has not answered yet". Deriving from
 * the raw status rather than the tone is what makes that possible.
 *
 * `active` exists so the in-progress step can be drawn as in-progress rather than
 * either finished or untouched — the missing third visual state.
 */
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
      // Reached once the provider has it, and obviously once it has settled.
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

/**
 * Inflow / outflow / net for a set of rows, by resolved direction.
 *
 * Mirrors the web Transactions page, which totals every row shown for the month
 * (it does not exclude internal moves — that exclusion belongs to the money
 * summary, not the ledger view). Amounts are rounded to kobo at the end so a
 * long run of additions cannot drift.
 */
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
  /** 0-indexed month, matched against the row's local month. Omit for no month filter. */
  month?: number;
  /** Full year, e.g. 2026. Omit for no year filter. */
  year?: number;
  /** A specific `type` value, or 'all'. */
  type?: string;
  /**
   * A resolved category, or 'all'. Preferred over `type` for filter chips: one
   * category (e.g. "transfer") spans several backend types (transfer_in,
   * transfer_out, bank_transfer), so filtering by raw type would hide rows.
   */
  category?: TxCategory | 'all';
  /** Free-text query against type, note, transfer note and reference. */
  search?: string;
  /** Wallet id used to resolve category on ambiguous rows. */
  myWalletId?: number | null;
}

/**
 * Filter rows for the list screen — pure, so the month/search/type logic is
 * tested without a renderer. A row with no parseable `createdAt` is dropped when
 * a month/year filter is active (it cannot be placed in a month), matching the
 * web page.
 */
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

/** Group rows into day buckets, newest first, for a chronological feed. */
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

/**
 * The narration the customer typed, or null.
 *
 * Extracted so the two callers cannot drift: this is what belongs in the DETAIL view and nowhere
 * else. It used to be the list row's title, which is the bug the functions below exist to fix.
 *
 * ## Why `displayTitle` sits between the two
 *
 * `transferNote` is what the CUSTOMER typed and outranks everything — nothing may rewrite a
 * customer's own words. `note` on a bill row is not the customer's words, it is what a write path
 * recorded, and for cable and electricity that was machine text ("DSTV (dstv-padi-n4-400) for IUC:
 * 2488624255"). The server now sends a cleaned `displayTitle` for exactly those rows, so it is
 * preferred over the raw note and ignored entirely when absent — which is what keeps an older
 * server, or an older cached response, rendering correctly.
 */
export function txNarration(tx: RawTransaction): string | null {
  const note = (tx.transferNote || tx.displayTitle || tx.note || '').trim();
  return note || null;
}

/**
 * The PRIMARY TITLE of a ledger row.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was wrong
 *
 * This was `txDescription`, which returned the customer's own narration whenever there was one. So a
 * transfer to a colleague was titled "carry buy airtime" — the note the sender typed, promoted to
 * the position a statement uses to say who was paid. A history screen full of those reads like a
 * list of half-remembered errands, and the one fact a customer scans for (who) was the one fact
 * missing.
 *
 * ## What it is now
 *
 *   debit   →  "Transfer to Ada Obi"
 *   credit  →  "Transfer from Chidi Nwosu"
 *
 * The narration is not lost. It moves to the detail view (see `txNarration`), which is where a note
 * to oneself belongs — findable when wanted, not competing with the counterparty for the title.
 *
 * ## Why the name is not always there, and why that is fine
 *
 * The server resolves `counterpartyName` from the wallet on the other side, or from the bank transfer
 * record. It comes back absent for rows that have no counterparty at all, and for rows whose
 * counterparty cannot be named — a closed account. Those fall back to the type label ("Transfer
 * sent"), which is what the row showed before any of this and is never blank.
 *
 * Deliberately NOT falling back to the narration. That would make the fix intermittent: most rows
 * titled by name, some still titled "carry buy airtime", with no way for a customer to know which
 * rule applied to which row. A consistent generic label is more legible than an inconsistent
 * specific one.
 */
export function txTitle(tx: RawTransaction, myWalletId?: number | null): string {
  const meta = classifyTransaction(tx, myWalletId);
  const name = String(tx.counterpartyName ?? '').trim();

  if (name && meta.category === 'transfer') {
    return meta.direction === 'in' ? `Transfer from ${name}` : `Transfer to ${name}`;
  }
  /*
   * A named counterparty on a non-transfer row — there are none today, but a future product could
   * add one — is still worth showing, just without the "Transfer" verb, which would be a lie.
   */
  if (name) return name;
  return meta.label;
}

/**
 * The SUBTITLE: when it happened, and what kind of thing it was.
 *
 * The category tag is new. The subtitle was the date alone, which meant a row identified its type
 * only through a small coloured icon — legible to somebody who already knows the icon set, and
 * nothing at all to anybody else. Naming the category in words costs one short string and makes the
 * row self-describing.
 *
 * `status` is appended by the caller rather than here, because a pending or failed row needs that
 * word in a different colour and this function returns plain text.
 */
export function txSubtitle(tx: RawTransaction, formattedDate: string, myWalletId?: number | null): string {
  const meta = classifyTransaction(tx, myWalletId);
  const tag = categoryLabel(meta.category);
  return tag ? `${formattedDate} · ${tag}` : formattedDate;
}

/**
 * The old title function.
 *
 * Kept as the narration-first description because the receipt builder and the detail header both want
 * exactly that — "what did the customer call this" — and deleting it would push the same
 * `transferNote || note || label` expression back into two screens.
 *
 * It must NOT be used for a list row's title. `txTitle` is that.
 */
export function txDescription(tx: RawTransaction, myWalletId?: number | null): string {
  return txNarration(tx) ?? classifyTransaction(tx, myWalletId).label;
}


export interface MoneySummary {
  moneyIn: number;
  moneyOut: number;
  net: number;
  /** Rows excluded because they had not settled. */
  unsettledCount: number;
  /** Rows excluded because they only moved money between the customer's own pots. */
  internalCount: number;
}

/**
 * Money in / money out for a period, with two deliberate exclusions.
 *
 * Mirrors web's `summariseMoney` in `lib/transactions.ts`, including both
 * exclusions and the reason for each:
 *
 *   1. **Unsettled rows** (pending, processing, failed) are not money that
 *      moved. Counting a failed debit as spending tells the customer they spent
 *      money they still have.
 *   2. **Internal moves** between the customer's own pots — wallet→card,
 *      wallet→vault — are neither income nor spending. Counting them would
 *      inflate BOTH sides: funding a card ₦2,000 would read as ₦2,000 spent,
 *      and the money has not left the customer.
 *
 * Both counts are returned so the screen can disclose what it left out rather
 * than silently showing a total that does not reconcile with the ledger.
 */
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
  /** Share of total spending, 0–100. */
  percent: number;
}

/**
 * Spending broken down by category, largest first.
 *
 * Outgoing, settled, non-internal rows only — the same three filters
 * `summariseMoney` applies, so the category totals always add up to that
 * function's `moneyOut`. If they did not, the screen would show a breakdown
 * that contradicted the headline figure directly above it.
 */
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
      // Guard the divide: with no spending at all every share is 0, not NaN.
      percent: grand > 0 ? Math.round((b.total / grand) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.total - a.total);
}
