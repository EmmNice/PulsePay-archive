import { toKobo, fromKobo, toMoneyNumber } from "./kobo";

/**
 * What a ledger row IS — its category, which way the money went, and whether it left the customer at
 * all — and the totals built on top of that.
 *
 * Icons are not here. They are presentation, and each platform maps a category to its own icon set.
 * Everything that decides a NUMBER the customer sees is here, once.
 */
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

export interface TxClassification {
  label: string;
  category: TxCategory;
  direction: TxDirection;
  /**
   * Money that moved between the customer's own balances — wallet to card, wallet to vault.
   *
   * Excluded from every spending and income total. Moving ₦50,000 into savings is not spending
   * ₦50,000, and a history screen that says it is has told the customer they are poorer than they are.
   */
  internal?: boolean;
}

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

/** Keyed by `transactions.type`, lower-cased. */
export const TRANSACTION_TYPES: Readonly<Record<string, TxClassification>> = {
  transfer_out: { label: "Transfer sent", category: "transfer", direction: "out" },
  bank_transfer: { label: "Bank transfer", category: "transfer", direction: "out" },

  transfer_in: { label: "Transfer received", category: "transfer", direction: "in" },
  credit: { label: "Money added", category: "funding", direction: "in" },
  funding: { label: "Money added", category: "funding", direction: "in" },
  topup: { label: "Money added", category: "funding", direction: "in" },

  airtime: { label: "Airtime", category: "airtime", direction: "out" },
  data: { label: "Data bundle", category: "data", direction: "out" },
  electricity: { label: "Electricity", category: "electricity", direction: "out" },
  cable: { label: "Cable TV", category: "cable", direction: "out" },
  bill_refund: { label: "Bill refund", category: "refund", direction: "in" },

  card_funding: { label: "Card funded", category: "cards", direction: "out", internal: true },
  card_withdrawal: { label: "Card withdrawal", category: "cards", direction: "in", internal: true },
  card_maintenance_fee: { label: "Card fee", category: "fees", direction: "out" },

  vault_deposit: { label: "Vault deposit", category: "savings", direction: "out", internal: true },
  vault_withdrawal: { label: "Vault withdrawal", category: "savings", direction: "in", internal: true },
  vault_maturity: { label: "Vault matured", category: "savings", direction: "in", internal: true },
  vault_break_penalty: { label: "Early withdrawal fee", category: "fees", direction: "out" },

  subscription: { label: "Subscription", category: "subscription", direction: "out" },
  kyc_lookup_fee: { label: "Verification fee", category: "fees", direction: "out" },
  p2p_transfer_fee: { label: "PulsePay transfer fee", category: "fees", direction: "out" },
  fee: { label: "Fee", category: "fees", direction: "out" },
  reversal: { label: "Reversal", category: "refund", direction: "in" },
  debit: { label: "Debit", category: "other", direction: "out" },
};

export const CARD_TX_TYPES = ["card_funding", "card_withdrawal", "card_maintenance_fee"] as const;

export interface ClassifiableTransaction {
  type?: string | null;
  direction?: string | null;
  amount?: string | number | null;
  status?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
  /**
   * Set by the SERVER when the other side is a PulsePay customer (api-server
   * transactions/counterparty.ts). Never inferred on a client from a name or a bank string.
   */
  counterpartyIsPulsePay?: boolean | null;
}

/**
 * Bank-rail rows the server has proven were between two PulsePay customers.
 *
 * Re-labelled as the PulsePay transfers they are. Category and label change; direction does not,
 * and neither does anything that decides an amount or a total — so web, mobile and the statement
 * still add up identically.
 */
const PEER_RELABEL: Readonly<Record<string, TxClassification>> = {
  funding: { label: "Transfer received", category: "transfer", direction: "in" },
  credit: { label: "Transfer received", category: "transfer", direction: "in" },
  topup: { label: "Transfer received", category: "transfer", direction: "in" },
  bank_transfer: { label: "Transfer sent", category: "transfer", direction: "out" },
};

/** The lower-cased type key a row is classified under. Platforms use it to pick an icon. */
export function transactionTypeKey(tx: ClassifiableTransaction): string {
  return String(tx.type ?? "").trim().toLowerCase();
}

export function humaniseType(type: unknown): string {
  const s = String(type ?? "").replace(/[_-]+/g, " ").trim();
  if (!s) return "Transaction";
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export function classifyTransaction(
  tx: ClassifiableTransaction,
  myWalletId?: number | null,
): TxClassification {
  const key = transactionTypeKey(tx);
  if (tx.counterpartyIsPulsePay === true && PEER_RELABEL[key]) return PEER_RELABEL[key]!;
  const mapped = TRANSACTION_TYPES[key];
  if (mapped) return mapped;

  const label = humaniseType(tx.type);
  const out: TxClassification = { label, category: "other", direction: "out" };
  const into: TxClassification = { label, category: "other", direction: "in" };

  // An unknown type: trust the ledger's own direction first, then which wallet received it.
  const dir = String(tx.direction ?? "").trim().toUpperCase();
  if (dir === "CREDIT") return into;
  if (dir === "DEBIT") return out;

  if (myWalletId != null && tx.toWalletId === myWalletId && tx.fromWalletId !== myWalletId) {
    return into;
  }
  return out;
}

export function txDirection(tx: ClassifiableTransaction, myWalletId?: number | null): TxDirection {
  return classifyTransaction(tx, myWalletId).direction;
}

/**
 * Whether the money definitely moved.
 *
 * A strict SUBSET of the server's settled set (`fin/categorise.ts`): a client must never count a row
 * the server would not. `pending`, `processing` and `failed` are not settled — the money has not moved,
 * or did not.
 */
export function isSettled(tx: Pick<ClassifiableTransaction, "status">): boolean {
  const s = String(tx.status ?? "").trim().toLowerCase();
  return s === "completed" || s === "success" || s === "successful" || s === "delivered";
}

export interface HistoryTotals {
  moneyIn: number;
  moneyOut: number;
  net: number;
  /** Rows that contributed to the totals. */
  countedRows: number;
  /** Settled moves between the customer's own balances — not income, not spending. */
  internalRows: number;
  /** Pending, processing or failed — shown in the list, never in a total. */
  unsettledRows: number;
}

/**
 * "Spent", "Received" and "Net" for a list of transactions.
 *
 * Both clients used to total EVERY row: a failed transfer counted as money spent, a pending one as
 * money gone, and moving savings into a vault as spending. This counts only settled rows that left or
 * reached the customer, in kobo.
 */
export function historyTotals(
  txs: readonly ClassifiableTransaction[],
  myWalletId?: number | null,
): HistoryTotals {
  let inKobo = 0;
  let outKobo = 0;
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
    const amount = toMoneyNumber(tx.amount);
    if (amount === null) continue;
    const kobo = Math.abs(toKobo(amount));
    if (meta.direction === "in") inKobo += kobo;
    else outKobo += kobo;
    countedRows++;
  }

  return {
    moneyIn: fromKobo(inKobo),
    moneyOut: fromKobo(outKobo),
    net: fromKobo(inKobo - outKobo),
    countedRows,
    internalRows,
    unsettledRows,
  };
}
