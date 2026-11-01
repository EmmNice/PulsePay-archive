// Itemised fee and charge detail for Fin.
//
// The total must equal netMoneyFlow()'s "Fees and charges" category: settled rows only, fee
// refunds subtracted, floored at zero. Transfer fees are not fee rows; `applyTransferFee` folds
// them into the `bank_transfer` ledger amount, so they sit inside Transfers. They are reported as
// a separate window from `bank_transfers.fee` (see buildTransferFeeWindow).
// A type missing from FEE_LABELS gets `typeEstablished: false` rather than a guessed label.
// Labels match the statement wording.

import { categorise, isSettled, type CategorisableTransaction } from "./categorise.js";

/** Kobo-precision rounding, matching netMoneyFlow's treatment of every total it returns. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Most itemised charges shown for one window. A month of fees fits comfortably. */
export const MAX_FEE_CHARGES = 25;

/**
 * Wording per fee type, taken from the statement renderer.
 * feesReconcile.test.ts asserts every FEE_TYPES member is present here.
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
  /** Whether the fee type has wording in FEE_LABELS. False renders as "type not recorded". */
  typeEstablished: boolean;
  /**
   * Whether a narration or reference ties this charge to a particular transaction.
   * Without one, Fin must not attribute the fee to a specific payment.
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
 * Strip a reference that could carry an account, card or phone number (10+ digits).
 * Internal references such as `PP-XFER-441` survive. `redactForModel` also checks downstream.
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
 * `transactions` must already be filtered to the window; `label`, `from` and `to` pass through unchanged.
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
    // Unsettled rows are excluded, as in netMoneyFlow, so the totals match.
    if (!isSettled(tx)) continue;

    const cat = categorise(tx);
    if (cat.key !== "fees") continue;

    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    if (cat.flow === "refund") {
      // Only a refund that offsets fees reduces the fee total.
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
 * Total the fees charged on external bank transfers in one window, from `bank_transfers.fee`.
 * Separate from buildFeeWindow because this money is already inside the Transfers category.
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
