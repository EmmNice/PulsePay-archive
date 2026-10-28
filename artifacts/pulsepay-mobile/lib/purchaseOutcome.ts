export type ProviderDeliveryStatus = 'delivered' | 'pending' | string | null | undefined;

export interface PurchaseResponse {
  status?: string | null;
  providerStatus?: ProviderDeliveryStatus;
  token?: string | null;
  id?: number;
  amount?: string | number | null;
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  createdAt?: string | null;
  walletTransactionReference?: string | null;
  gatewayTransactionReference?: string | null;
  availableBalanceAfter?: string | number | null;
}

export interface PurchaseOutcome {
  delivered: boolean;
  /** `refunded`: it did not go through and the money is back. Not pending, so not a clock. */
  tone: 'success' | 'pending' | 'refunded';
  title: string;
  body: string;
  showHistoryHint: boolean;
  what: string;
}

const TERMINAL_LEDGER_STATUSES = ['completed', 'refunded', 'failed'] as const;

export function isTerminalLedgerStatus(status: string | null | undefined): boolean {
  return TERMINAL_LEDGER_STATUSES.includes(String(status ?? '').toLowerCase() as never);
}

export function describePurchaseOutcome(
  response: PurchaseResponse | null | undefined,
  what: string,
): PurchaseOutcome {
  const provider = String(response?.providerStatus ?? '').toLowerCase();
  const ledger = String(response?.status ?? '').toLowerCase();

  if (ledger === 'refunded' || ledger === 'failed') {
    return refundedOutcome(what);
  }

  if (provider === 'delivered') {
    return deliveredOutcome(what);
  }

  return {
    delivered: false,
    tone: 'pending',
    title: 'Transaction in progress',
    body:
      `Your wallet has been debited for ${what}. The transaction is being processed and ` +
      `is usually completed within a few minutes. If it cannot be completed, your wallet ` +
      `will be refunded automatically.`,
    showHistoryHint: true,
    what,
  };
}

function deliveredOutcome(what: string): PurchaseOutcome {
  return {
    delivered: true,
    tone: 'success',
    title: 'Transaction successful',
    body: `${what} was delivered successfully. A receipt is available in your transaction history.`,
    showHistoryHint: false,
    what,
  };
}

function refundedOutcome(what: string): PurchaseOutcome {
  return {
    delivered: false,
    tone: 'refunded',
    title: 'Transaction not completed',
    body: `${what} could not be completed. Your wallet has been refunded in full. No further action is required.`,
    showHistoryHint: true,
    what,
  };
}

export function describeResolvedOutcome(
  what: string,
  ledgerStatus: string | null | undefined,
): PurchaseOutcome | null {
  const ledger = String(ledgerStatus ?? '').toLowerCase();
  if (ledger === 'completed') return deliveredOutcome(what);
  if (ledger === 'refunded' || ledger === 'failed') return refundedOutcome(what);
  return null;
}

export function shouldCelebrate(outcome: PurchaseOutcome): boolean {
  return outcome.delivered;
}

export function describeRefundedError(err: unknown, what: string): PurchaseOutcome | null {
  const e = err as { status?: unknown; data?: Record<string, unknown> } | null;
  if (!e || e.status !== 409) return null;
  const data = e.data ?? {};
  if (data.refunded !== true) return null;
  const serverMessage =
    typeof data.message === "string" && data.message.trim() ? data.message.trim() : null;
  // Provider names, paths and response codes are operational evidence, not customer guidance. The
  // server now scrubs these too; this keeps older deployments and future adapters from leaking them.
  const customerSafeMessage =
    serverMessage && !/\b9psb\b|response\s*code|\/vas\/api\//i.test(serverMessage)
      ? serverMessage
      : null;
  const outcome = refundedOutcome(what);
  return customerSafeMessage ? { ...outcome, body: customerSafeMessage } : outcome;
}
