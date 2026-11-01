import { customerGatewayReference, maskTail, sanitizeCustomerNote } from './customerFacing';
import { formatNaira } from './formatMoney';
import { receiptFieldsFromNote } from './receiptFields';

export { maskTail as maskAccountNumber };
import {
  classifyTransaction,
  parseAmount,
  statusPresentation,
  txTitle,
} from './transactionsLogic';
import type { ReceiptData } from './receipt';
import { markForTransaction, type CounterpartyMarkSpec } from './counterpartyMark';

export interface ReceiptOwner {
  accountName?: string | null;
  accountNumber?: string | null;
}

export interface ReceiptSource {
  amount?: string | number | null;
  status?: string | null;
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
  createdAt?: string | null;
  walletTransactionReference?: string | null;
  customerReference?: string | null;
  gatewayTransactionReference?: string | null;
  availableBalanceAfter?: string | number | null;
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyBankLogoUrl?: string | null;
  counterpartyIsPulsePay?: boolean | null;
  counterpartyAccountNumber?: string | null;
  displayTitle?: string | null;
  meterToken?: string | null;
}

export function buildTransactionReceipt(
  tx: ReceiptSource,
  owner: ReceiptOwner = {},
): ReceiptData {
  const meta = classifyTransaction(tx as Parameters<typeof classifyTransaction>[0]);
  const status = statusPresentation(tx.status);

  const walletRef = tx.walletTransactionReference?.trim() || null;
  const mainReference = tx.customerReference?.trim() || walletRef;

  return {
    title: txTitle(tx as Parameters<typeof txTitle>[0]),
    amount: formatNaira(parseAmount(tx.amount)),
    incoming: meta.direction === 'in',
    statusLabel: status.label,
    statusTone: status.tone,
    reference: mainReference,
    createdAt: tx.createdAt ?? null,
    mark: markForTransaction(tx),
    accountName: receiptShowsSender(tx.type, meta.direction === 'out')
      ? owner.accountName ?? null
      : null,
    accountNumber: receiptShowsSender(tx.type, meta.direction === 'out')
      ? maskTail(owner.accountNumber)
      : null,
    rows: [
      ...(tx.counterpartyBank ? [{ label: 'Destination bank', value: tx.counterpartyBank }] : []),
      ...(tx.counterpartyAccountNumber?.trim()
        ? [{ label: 'Destination account', value: tx.counterpartyAccountNumber.trim() }]
        : []),
      ...receiptFieldsFromNote(sanitizeCustomerNote(tx.note), { meterToken: tx.meterToken }),
      ...(tx.transferNote ? [{ label: 'Transfer note', value: tx.transferNote }] : []),
      ...(walletRef && walletRef !== mainReference
        ? [{ label: 'Transaction ID', value: walletRef }]
        : []),
      ...(customerGatewayReference(tx.gatewayTransactionReference) &&
      tx.gatewayTransactionReference!.trim() !== mainReference
        ? [{ label: 'Gateway reference', value: tx.gatewayTransactionReference!.trim() }]
        : []),
    ],
  };
}

export interface TransferReceiptPayload {
  reference?: string | null;
  type?: string | null;
  amount?: number | string | null;
  fee?: number | string | null;
  total?: number | string | null;
  status?: string | null;
  recipient?: string | null;
  destination?: string | null;
  timestamp?: string | null;
}

export function receiptShowsSender(
  type: string | null | undefined,
  outbound: boolean,
): boolean {
  if (!outbound) return false;
  return /transfer/i.test(String(type ?? ''));
}

export function buildTransferReceipt(
  payload: TransferReceiptPayload,
  owner: ReceiptOwner = {},
  note?: string | null,
  /** The recipient's bank logo, or PulsePay's mark, which the send screen knows. */
  mark?: CounterpartyMarkSpec | null,
): ReceiptData {
  const recipient = String(payload.recipient ?? '').trim();
  const fee = payload.fee == null ? 0 : parseAmount(payload.fee);

  const status = statusPresentation(payload.status ?? 'completed');

  return {
    title: recipient ? `Transfer to ${recipient}` : (payload.type ?? 'Transfer'),
    amount: formatNaira(parseAmount(payload.amount)),
    incoming: false,
    statusLabel: status.label,
    statusTone: status.tone,
    reference: payload.reference ?? null,
    createdAt: payload.timestamp ?? null,
    mark: mark ?? null,
    accountName: receiptShowsSender(payload.type ?? 'transfer', true)
      ? owner.accountName ?? null
      : null,
    accountNumber: maskTail(owner.accountNumber),
    rows: [
      ...(payload.destination ? [{ label: 'Destination', value: payload.destination }] : []),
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
