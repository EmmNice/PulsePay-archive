// Fee and charge detail, itemised.
//
// Fin could already state a fee TOTAL, because "Fees and charges" is one of the categories
// netMoneyFlow() returns. What it could not do was answer the obvious follow-up — "what were
// they for?" — because the individual rows never left the ledger. The customer was sent to the
// transaction list to do by hand something PulsePay already knew.
//
// Two rules shape this module, and both exist to stop Fin stating a fee figure that contradicts
// a figure it stated a moment earlier.
//
// ## 1. The total here MUST equal the "Fees and charges" category total
//
// So the arithmetic is netMoneyFlow()'s arithmetic, deliberately duplicated: settled rows only,
// fee refunds subtracted rather than listed as income, floored at zero. If this module summed
// fees its own way, a customer asking "how much in fees?" and "what were my fees for?" would get
// two different totals from the same assistant in the same conversation, and neither would be
// trustworthy afterwards.
//
// ## 2. A transfer fee is NOT one of these rows
//
// `applyTransferFee` writes the margin to `platform_revenue` and folds it into the ledger amount
// of the `bank_transfer` row (`total = amount + fee`, routes.ts). So a transfer fee is already
// counted inside the Transfers category and appears nowhere in the fee category. Adding it to the
// fee total would double-count it against Transfers; omitting it entirely would understate what
// the customer actually paid to move money.
//
// It is therefore reported as a SEPARATE window with an explicit "already inside Transfers"
// caveat, sourced from `bank_transfers.fee` — which is the only authoritative per-transfer record
// of it. See buildTransferFeeWindow.
//
// ## Why `typeEstablished` exists
//
// A charge whose type is not in FEE_LABELS gets `typeEstablished: false`, and the prompt turns
// that into "the available data doesn't specify the exact fee type". The alternative — passing
// the raw column value through, or letting the model pick the likeliest-sounding reason — is how
// an assistant invents a reason for taking someone's money. The labels below are PulsePay's own
// statement wording, not new prose, so a fee is described the same way here as on the statement.

import { categorise, isSettled, type CategorisableTransaction } from "./categorise.js";

/** Kobo-precision rounding, matching netMoneyFlow's treatment of every total it returns. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Most itemised charges shown for one window. A month of fees fits comfortably. */
export const MAX_FEE_CHARGES = 25;

/**
 * Human wording per fee type, taken from the statement renderer so the two agree.
 *
 * A type absent from this map is NOT given an invented label — it becomes
 * `typeEstablished: false`. feesReconcile.test.ts asserts every member of FEE_TYPES is
 * present, so adding a fee type without wording fails the build rather than silently
 * degrading every fee answer.
 */
export const FEE_LABELS: Readonly<Record<string, string>> = {
  card_maintenance_fee: "Card maintenance fee",
  card_issuance_fee: "Card issuance fee",
  card_failed_txn_fee: "Declined card transaction fee",
  card_reversal_recovery: "Reversed card withdrawal recovered",
  card_fee_recovery: "Outstanding card fee settlement",
  vault_break_penalty: "Early vault withdrawal fee",
  kyc_lookup_fee: "Identity verification fee",
  utility_convenience_fee: "Bill payment convenience fee",
  transfer_margin: "Transfer fee",
  p2p_transfer_fee: "PulsePay transfer fee",
};

export interface FeeCharge {
  date: string;
  amount: number;
  /** Internal column value. Kept for logic and tests; the prompt never renders it. */
  type: string;
  /** PulsePay's own wording, or "" when the type is not established. */
  label: string;
  /**
   * Whether the ledger records WHAT KIND of fee this is.
   *
   * False only when a type reaches the fee category without wording in FEE_LABELS — which cannot
   * happen today (feesReconcile asserts every FEE_TYPES member is labelled) and is the point:
   * when someone adds a fee type and forgets the wording, the charge degrades to "type not
   * recorded" instead of being rendered with a guessed or raw internal name.
   */
  typeEstablished: boolean;
  /**
   * Whether anything ties this charge to a particular transaction.
   *
   * This is the uncertainty that actually occurs. A fee row carries a type, so Fin can say what
   * KIND of charge it was, but a row with neither a narration nor a reference cannot be linked to
   * the payment that caused it. Saying "this ₦500 was the fee on your DStv payment" on that
   * evidence is a guess, and the customer would act on it.
   */
  linkEstablished: boolean;
  note: string;
  status: string;
  reference: string;
}

export interface FeeWindow {
  label: string;
  from: string;
  to: string;
  /** Net of fee refunds. Equal, by construction, to the Fees and charges category total. */
  total: number;
  chargeCount: number;
  refundedTotal: number;
  refundCount: number;
  byType: Array<{ label: string; total: number; count: number; established: boolean }>;
  charges: FeeCharge[];
  truncated: boolean;
}

export interface TransferFeeWindow {
  label: string;
  from: string;
  to: string;
  total: number;
  count: number;
}

export interface FeeContext {
  windows: FeeWindow[];
  transferFees?: TransferFeeWindow[];
}

function isoDay(value: Date | string | null | undefined): string {
  if (!value) return "unknown date";
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? "unknown date" : d.toISOString().slice(0, 10);
}

/**
 * Strip a reference that could carry an account, card or phone number.
 *
 * Internal references (`PP-XFER-441`, `VAULT-AF-12-20260927T0900`) are useful to quote at
 * support and survive this. `redactForModel` would also catch a long digit run downstream;
 * doing it here as well means the context object itself never holds one.
 */
export function sanitiseReference(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (/\d{10,}/.test(value)) return "";
  return value.length > 48 ? `${value.slice(0, 48)}…` : value;
}

function safeNote(tx: CategorisableTransaction): string {
  const raw = String(tx.note ?? tx.transferNote ?? "").trim();
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

/**
 * Itemise the fee category for one window.
 *
 * `transactions` must already be filtered to the window; `label`, `from` and `to` are carried
 * through verbatim so the prompt can state the window alongside every figure.
 */
export function buildFeeWindow(params: {
  label: string;
  from: string;
  to: string;
  transactions: readonly CategorisableTransaction[];
  maxCharges?: number;
}): FeeWindow {
  const max = params.maxCharges ?? MAX_FEE_CHARGES;

  let charged = 0;
  let refundedTotal = 0;
  let refundCount = 0;
  const byType = new Map<string, { label: string; total: number; count: number; established: boolean }>();
  const charges: FeeCharge[] = [];

  for (const tx of params.transactions) {
    // Unsettled rows are excluded for the same reason netMoneyFlow excludes them: an
    // outcome that has not happened is not a charge. Including one here would put this
    // total above the category total.
    if (!isSettled(tx)) continue;

    const cat = categorise(tx);
    if (cat.key !== "fees") continue;

    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    if (cat.flow === "refund") {
      // Only a refund that offsets fees comes off the fee total. A bill refund or a bare
      // reversal offsets nothing and is not a fee event at all.
      if (cat.offsets !== "fees") continue;
      refundedTotal += amount;
      refundCount += 1;
      continue;
    }

    if (cat.flow !== "out") continue;

    const type = String(tx.type ?? "").trim();
    const label = FEE_LABELS[type] ?? "";
    const established = label !== "";

    charged += amount;

    const key = established ? type : "__unestablished__";
    const row = byType.get(key) ?? {
      label: established ? label : "",
      total: 0,
      count: 0,
      established,
    };
    row.total += amount;
    row.count += 1;
    byType.set(key, row);

    const note = safeNote(tx);
    const reference = sanitiseReference(
      (tx as { gatewayTransactionReference?: unknown }).gatewayTransactionReference,
    );

    charges.push({
      date: isoDay(tx.createdAt),
      amount: round2(amount),
      type,
      label,
      typeEstablished: established,
      linkEstablished: note !== "" || reference !== "",
      note,
      status: String(tx.status ?? "unknown").trim().toLowerCase() || "unknown",
      reference,
    });
  }

  charges.sort((a, b) => (a.date === b.date ? b.amount - a.amount : a.date < b.date ? 1 : -1));

  return {
    label: params.label,
    from: params.from,
    to: params.to,
    // Mirrors netMoneyFlow: refunds subtract, and the result cannot go negative.
    total: round2(Math.max(0, charged - refundedTotal)),
    chargeCount: charges.length,
    refundedTotal: round2(refundedTotal),
    refundCount,
    byType: [...byType.values()]
      .map((r) => ({ ...r, total: round2(r.total) }))
      .sort((a, b) => b.total - a.total),
    charges: charges.slice(0, max),
    truncated: charges.length > max,
  };
}

export interface TransferFeeRecord {
  fee: unknown;
  createdAt?: Date | string | null;
  status?: string | null;
}

/**
 * Total the fees charged on external bank transfers in one window.
 *
 * Sourced from `bank_transfers.fee`, the only per-transfer record of the margin. Reported
 * separately from buildFeeWindow because this money is already counted inside the Transfers
 * category — see the module header.
 */
export function buildTransferFeeWindow(params: {
  label: string;
  from: string;
  to: string;
  transfers: readonly TransferFeeRecord[];
}): TransferFeeWindow {
  let total = 0;
  let count = 0;

  for (const t of params.transfers) {
    // A failed transfer's fee is reversed with it, so only settled transfers are counted.
    if (!isSettled({ status: t.status })) continue;
    const fee = Math.abs(Number(t.fee) || 0);
    if (fee === 0) continue;
    total += fee;
    count += 1;
  }

  return {
    label: params.label,
    from: params.from,
    to: params.to,
    total: round2(total),
    count,
  };
}
