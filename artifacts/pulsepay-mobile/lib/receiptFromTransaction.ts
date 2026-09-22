/**
 * One receipt, wherever it is shared from.
 *
 * ## Why this is its own module
 *
 * This description was built inline inside `app/transaction-detail.tsx`, which was fine while
 * that was the only screen in the product that could produce a receipt — and it was. A customer
 * who had just paid a bill or sent a transfer got a tick, a sentence, and a "Done" button: no
 * amount, no reference, no date, nothing to keep and no way to send it. To get a receipt for the
 * payment they had made ten seconds earlier they had to leave the screen, open Transactions, find
 * the row and tap into it.
 *
 * The obvious fix — a share button on each success screen — is also how a product ends up with
 * five receipts that disagree. A transfer receipt with the recipient's name in one place and a
 * bill receipt with it in another is worse than one receipt, because a customer comparing two
 * PulsePay documents cannot tell which is authoritative.
 *
 * So the description lives here, every surface builds it from the same transaction row, and the
 * PDF is identical no matter which screen produced it. Pure — no `react-native`, no `lib/api` —
 * so the fields on a document customers use as evidence are unit-testable.
 */

import { customerGatewayReference, maskTail, sanitizeCustomerNote } from './customerFacing';
import { formatNaira } from './formatMoney';
import { receiptFieldsFromNote } from './receiptFields';

/*
 * Masking lives in `customerFacing`, which is the module that owns what a customer may see. It was
 * briefly duplicated here; one rule in one place is what stops the receipt and the transaction detail
 * masking to different shapes. Re-exported under the old name so existing importers keep working.
 */
export { maskTail as maskAccountNumber };
import {
  classifyTransaction,
  parseAmount,
  statusPresentation,
  txTitle,
} from './transactionsLogic';
import type { ReceiptData } from './receipt';

/**
 * Everything a receipt needs that is not on the transaction row.
 *
 * The customer's own name and account number are the document's "from". They come from the
 * session rather than the ledger, which is why they are passed in rather than looked up: this
 * module must stay pure, and a receipt built without them is still a valid receipt.
 */
export interface ReceiptOwner {
  accountName?: string | null;
  accountNumber?: string | null;
}

/** The transaction fields a receipt reads. Structural, so a schema change cannot widen it. */
export interface ReceiptSource {
  amount?: string | number | null;
  status?: string | null;
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
  createdAt?: string | null;
  walletTransactionReference?: string | null;
  /**
   * The reference the SERVER says to show, derived once in `withCounterparties`.
   *
   * Preferred over `walletTransactionReference` because that is a UUID: correct, unique, and
   * unusable on a receipt somebody means to keep or quote. Optional so a response from an
   * older server still renders.
   */
  customerReference?: string | null;
  gatewayTransactionReference?: string | null;
  availableBalanceAfter?: string | number | null;
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyAccountNumber?: string | null;
  /**
   * The prepaid electricity token, from its own ledger column.
   *
   * Preferred over anything the note carries, because the note used to have the token appended to it
   * and the receipt consequently printed the meter number and the token as a single unbroken value.
   */
  meterToken?: string | null;
}

export function buildTransactionReceipt(
  tx: ReceiptSource,
  owner: ReceiptOwner = {},
): ReceiptData {
  const meta = classifyTransaction(tx as Parameters<typeof classifyTransaction>[0]);
  const status = statusPresentation(tx.status);

  /*
   * The three identifiers a transaction can have, resolved ONCE.
   *
   * They were resolved in two places — `reference` below and the rows further down — and that is
   * how the same string came to be printed twice under two labels. Naming them here is what lets
   * the rows compare themselves against what the document already shows.
   *
   *   mainReference  what the receipt prints as REFERENCE. The server-derived customer reference
   *                  when there is one (`TXN-20260910-0164`), otherwise the transaction's own id.
   *   walletRef      the transaction's own id. Becomes `mainReference` when there is no customer
   *                  reference, which is exactly when it must NOT also print as "Transaction ID".
   *
   * Trimmed before comparing: a trailing space is not a different identifier, and an untrimmed
   * mismatch would print the duplicate this is meant to suppress.
   */
  const walletRef = tx.walletTransactionReference?.trim() || null;
  const mainReference = tx.customerReference?.trim() || walletRef;

  return {
    /*
     * The counterparty, matching the list row and the detail header.
     *
     * Was `meta.label` once, so an exported receipt read "Transfer sent" with the recipient's
     * name nowhere on a document whose entire purpose is to prove who was paid.
     */
    title: txTitle(tx as Parameters<typeof txTitle>[0]),
    amount: formatNaira(parseAmount(tx.amount)),
    incoming: meta.direction === 'in',
    statusLabel: status.label,
    statusTone: status.tone,
    reference: mainReference,
    createdAt: tx.createdAt ?? null,
    /*
     * The sender's name, on a bank transfer only — see `sendersNameBelongsOnReceipt`.
     * `availableBalanceAfter` is deliberately not read: the balance no longer appears on a
     * receipt at all (see the note in `lib/receipt.ts`).
     */
    accountName: receiptShowsSender(tx.type, meta.direction === 'out')
      ? owner.accountName ?? null
      : null,
    /*
     * The customer's own wallet number, on a transfer only, and masked.
     *
     * It used to print in full on EVERY receipt — including a ₦700 electricity bill, where a
     * customer's own NUBAN sat on a document they might forward to prove a payment. Two changes:
     * it now follows the same rule as the sender's name (transfers, outbound — never a bill), and
     * even there only the last four digits show. A bill receipt no longer carries an account number
     * at all, because the payer's wallet number is not part of what a bill payment proves.
     */
    accountNumber: receiptShowsSender(tx.type, meta.direction === 'out')
      ? maskTail(owner.accountNumber)
      : null,
    /*
     * ONLY what the document's header cannot already say.
     *
     * These rows used to repeat Type, Date, Time, Status and Amount — five of eight rows
     * restating what the receipt prints at the top in larger type, which pushed the details
     * actually unique to this transaction below the fold.
     */
    rows: [
      /*
       * The counterparty's account, when the row has one. `accountName`/`accountNumber` above are
       * the customer's own — the receipt's "from". These are the "to", which a bank receipt is not
       * a bank receipt without.
       */
      ...(tx.counterpartyBank ? [{ label: 'Destination bank', value: tx.counterpartyBank }] : []),
      /*
       * The destination account, IN FULL on the receipt.
       *
       * It was masked to its last four, on the reasoning that a shared receipt should not publish
       * the beneficiary's number. But consider who a transfer receipt is shared WITH: the
       * beneficiary. This document's job is to be sent to the person who was paid, as proof the
       * money went to them — and `•••• 6789` cannot prove that. They already know their own
       * account number; what they need is confirmation that it is the one the money reached.
       *
       * A masked receipt fails the single task it exists for, and the customer's workaround is to
       * screenshot something else or read the number out, which is worse for everyone.
       *
       * Deliberately scoped to the FULL RECEIPT. The transaction detail ROW stays masked
       * (`transaction-detail.tsx`): that screen is glanced at, scrolled past and screenshotted
       * incidentally, whereas opening the full receipt is a deliberate act by the account holder
       * to produce a shareable document. Same number, two contexts, two rules.
       */
      ...(tx.counterpartyAccountNumber?.trim()
        ? [{ label: 'Destination account', value: tx.counterpartyAccountNumber.trim() }]
        : []),
      /*
       * The note, broken into real fields. A data receipt used to carry one row reading
       * `Note: Data bundle (GLO 1GB · 30 days) for 08012345678` — every fact present, none of it
       * usable, and the number that was topped up the least prominent thing on the page.
       */
      ...receiptFieldsFromNote(sanitizeCustomerNote(tx.note), { meterToken: tx.meterToken }),
      ...(tx.transferNote ? [{ label: 'Transfer note', value: tx.transferNote }] : []),
      /*
       * The transaction's own id, which the full receipt did not carry.
       *
       * Reported as "the full receipt doesn't have transaction ID, please add them, don't
       * fabricate". It is not fabricated and it is not new data: `walletTransactionReference` is
       * the id this transaction is stored under, and the transaction detail screen has always
       * shown it under exactly this label. The receipt simply never printed it, so a customer
       * quoting a receipt to support could give the customer-facing reference and nothing that
       * points at the row itself.
       *
       * Omitted when it IS the main reference — which happens on any transaction with no
       * server-derived `customerReference`, because `mainReference` falls back to this very value.
       * Printing it twice under two labels is the duplication this change exists to remove, not a
       * different flavour of it.
       */
      ...(walletRef && walletRef !== mainReference
        ? [{ label: 'Transaction ID', value: walletRef }]
        : []),
      /*
       * The gateway reference, on two conditions.
       *
       * FIRST, only when it is one the customer can use. A reversal's gateway reference is
       * `XFER-REFUND-<id>` — an internal reconciliation key — and printing it as "Gateway
       * reference" put PulsePay's refund plumbing on a receipt. `customerGatewayReference` returns
       * null for the internal schemes, so the row disappears.
       *
       * SECOND, only when it is not the reference already on the document. Reported as "I am
       * seeing gateway reference and reference as same number, can you just keep one reference
       * instead of duplicate" — and it is genuinely the same string on the rails where the
       * provider echoes the reference we sent it, which is most of the bill and airtime traffic.
       * Two labels over one value reads as two identifiers, so somebody quoting "the gateway
       * reference" to support is quoting something that does not independently exist.
       *
       * Compared against `mainReference` rather than against the raw field, because that is what
       * the receipt actually prints.
       */
      ...(customerGatewayReference(tx.gatewayTransactionReference) &&
      tx.gatewayTransactionReference!.trim() !== mainReference
        ? [{ label: 'Gateway reference', value: tx.gatewayTransactionReference!.trim() }]
        : []),
    ],
  };
}


/**
 * The receipt block the transfer routes already return.
 *
 * `POST /api/transfers/internal` and `/external` both answer with a `receipt` object — reference,
 * amount, fee, recipient, destination, timestamp — and both screens were discarding it entirely:
 * `await api.post(...)`, no capture, then a tick and "₦5,000.00 sent to ADAEZE OKONKWO". The
 * reference for the transfer the customer had just made was in the response they never read.
 */
export interface TransferReceiptPayload {
  reference?: string | null;
  /** "Bank Transfer" | "PulsePay Transfer" — the server's own wording. */
  type?: string | null;
  amount?: number | string | null;
  fee?: number | string | null;
  total?: number | string | null;
  status?: string | null;
  recipient?: string | null;
  /** The bank name, or "PulsePay Wallet" for an internal transfer. */
  destination?: string | null;
  timestamp?: string | null;
}

/**
 * Does the sender's own name belong on this receipt?
 *
 * ## The rule: every transfer, no bill
 *
 * A transfer receipt is a document the customer hands to somebody — a landlord, a supplier,
 * a colleague — as proof of who paid, and it is useless for that without a name on it. That
 * is true whether the money went to another bank or to another PulsePay wallet: the receipt
 * leaves PulsePay either way, and the person holding it needs to see who sent it.
 *
 * The first version of this restricted it to bank transfers on the reasoning that a PulsePay
 * recipient already sees the sender in their own app. That was corrected: what the recipient
 * sees in the app is not what a forwarded PDF says, and a receipt that names nobody is not
 * proof of anything.
 *
 * A bill is different and keeps the name off. "From: Godson Chukwuemeka" on a ₦97 airtime
 * receipt tells the only person who will ever read it something they already know, and it
 * cost a row on a card that was taller than the screen.
 *
 * ## Why direction is part of it
 *
 * `accountName` is the account HOLDER's own name, printed under a label reading "From". On
 * money arriving, the holder is the person who received it — so an inbound receipt was
 * naming the wrong party. Outbound only.
 */
export function receiptShowsSender(
  /** The ledger `type` or the route's own wording — `transfer_out`, "Bank Transfer", … */
  type: string | null | undefined,
  outbound: boolean,
): boolean {
  if (!outbound) return false;
  // Catches `transfer_out`, `bank_transfer`, "Bank Transfer" and "PulsePay Transfer" alike,
  // and not `airtime`, `data`, `electricity`, `cable` or `card_funding`.
  return /transfer/i.test(String(type ?? ''));
}

export function buildTransferReceipt(
  payload: TransferReceiptPayload,
  owner: ReceiptOwner = {},
  /** What the customer wrote on it, which the response does not echo back. */
  note?: string | null,
): ReceiptData {
  const recipient = String(payload.recipient ?? '').trim();
  const fee = payload.fee == null ? 0 : parseAmount(payload.fee);

  /*
   * `completed` when the route did not say.
   *
   * Only the internal route omits it, and it omits it because there is nothing to wait for: an
   * internal transfer is a double entry that has already settled by the time the response is
   * written. The external route always sends its own status, and `processing` there must survive —
   * defaulting the other way would tell a customer their money had arrived at another bank when
   * PulsePay is still confirming it.
   */
  const status = statusPresentation(payload.status ?? 'completed');

  return {
    title: recipient ? `Transfer to ${recipient}` : (payload.type ?? 'Transfer'),
    amount: formatNaira(parseAmount(payload.amount)),
    incoming: false,
    statusLabel: status.label,
    statusTone: status.tone,
    reference: payload.reference ?? null,
    createdAt: payload.timestamp ?? null,
    /*
     * Always a transfer, and always outbound — this builder is only ever called from the two
     * send screens. Routed through the shared predicate anyway so there is one rule rather
     * than a `true` here and a condition there.
     */
    accountName: receiptShowsSender(payload.type ?? 'transfer', true)
      ? owner.accountName ?? null
      : null,
    // Masked, like the transaction-built receipt above. This builder is transfers-only, so the
    // number always shows (masked) rather than being conditionally dropped as it is for a bill.
    accountNumber: maskTail(owner.accountNumber),
    rows: [
      ...(payload.destination ? [{ label: 'Destination', value: payload.destination }] : []),
      /*
       * The fee, and the total it makes.
       *
       * Shown only when there IS one — an internal transfer is free and a "Fee: ₦0.00" row invites
       * the question of why it is there. Where a fee was charged, the total is the figure that left
       * the wallet, and a receipt that shows the amount without it understates what the transfer
       * actually cost.
       */
      ...(fee > 0
        ? [
            { label: 'Fee', value: formatNaira(fee) },
            {
              label: 'Total debited',
              value: formatNaira(
                payload.total == null ? parseAmount(payload.amount) + fee : parseAmount(payload.total),
              ),
            },
          ]
        : []),
      ...(note?.trim() ? [{ label: 'Transfer note', value: note.trim() }] : []),
    ],
  };
}
