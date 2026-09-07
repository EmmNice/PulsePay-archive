/**
 * What to tell a customer after a bill purchase.
 *
 * ## The bug this exists to end
 *
 * All four purchase screens did this:
 *
 *     await api.post('/api/data/topup', ...)
 *     setSuccess(true)
 *
 * `setSuccess(true)` on any 2xx. The server has always returned
 * `providerStatus: "delivered" | "pending"` alongside the transaction, and no
 * screen read it. So:
 *
 *   - a vend the telco merely ACCEPTED showed a green "Data Activated!";
 *   - a vend that later failed and was auto-refunded by the reconciler had
 *     already shown "Successful" — the customer saw success, then a silent refund
 *     appeared in their history;
 *   - the `status` field in the body was the PRE-vend row anyway, so even a screen
 *     that had read it would have been misled.
 *
 * A payment app that says "Successful" when it means "we have asked" is the
 * single most damaging thing it can do, because the customer stops watching. They
 * close the app, tell the person the airtime is sent, and find out later.
 *
 * ## Three outcomes, not two
 *
 * `delivered` — the telco confirmed it. Say so.
 * `pending`   — accepted, outcome unknown. Say THAT, and point at history.
 * (failure arrives as a non-2xx and is handled by the catch, which already
 *  distinguishes a refund from a lost response via `isTransportFailure`.)
 *
 * Pure, so the wording is testable without mounting a screen — which is how the
 * old behaviour survived: nothing asserted what the success screen claimed.
 */

export type ProviderDeliveryStatus = 'delivered' | 'pending' | string | null | undefined;

export interface PurchaseResponse {
  /** Our ledger's view of the money. */
  status?: string | null;
  /** What the telco said about delivery. */
  providerStatus?: ProviderDeliveryStatus;
  token?: string | null;
  /*
   * ── The receipt fields, which were always in the response ──────────────────
   *
   * Every bill route answers with the freshly re-read ledger row spread whole (see
   * `billPurchaseResponse` on the server), so all of this has been arriving at the success screen
   * since that route was written. The type stopped at three fields, so the screens could not see
   * it, and a customer who wanted a receipt for the payment they had just made had to go and find
   * it in their history.
   *
   * Declared as optional because an older server build, or a route that has not been re-read, must
   * degrade to no receipt rather than to a receipt with holes in it.
   */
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
  /** True ONLY when the provider confirmed delivery. Drives the green screen. */
  delivered: boolean;
  tone: 'success' | 'pending';
  title: string;
  body: string;
  /** Whether to nudge the customer toward their transaction history. */
  showHistoryHint: boolean;
}

/**
 * Decide what the outcome screen says.
 *
 * `what` is the human description of the thing bought — "₦200 Glo airtime",
 * "1.5GB · 30 days" — and is used in both branches so the copy names the purchase
 * rather than saying "your transaction".
 *
 * Defaults to PENDING when `providerStatus` is missing or unrecognised. That
 * direction is deliberate: an older server build, a proxy dropping the field, or
 * a shape we do not recognise must not be read as confirmation. Under-claiming
 * costs the customer a glance at their history; over-claiming is the bug.
 */
export function describePurchaseOutcome(
  response: PurchaseResponse | null | undefined,
  what: string,
): PurchaseOutcome {
  const provider = String(response?.providerStatus ?? '').toLowerCase();
  const ledger = String(response?.status ?? '').toLowerCase();

  /*
   * A refund can only be visible here if the response was still a 2xx, which the
   * routes do not currently do — but if that ever changes, "refunded" must never
   * read as success, so it is handled rather than falling through to the default.
   */
  if (ledger === 'refunded' || ledger === 'failed') {
    return {
      delivered: false,
      tone: 'pending',
      title: 'Transaction not completed',
      body: `${what} could not be completed. Your wallet has been refunded in full. No further action is required.`,
      showHistoryHint: true,
    };
  }

  if (provider === 'delivered') {
    return {
      delivered: true,
      tone: 'success',
      title: 'Transaction successful',
      body: `${what} was delivered successfully. A receipt is available in your transaction history.`,
      showHistoryHint: false,
    };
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
  };
}

/**
 * Whether to fire the success haptic.
 *
 * Separated because a success buzz is itself a claim. Feeling the confirmation
 * pattern for a purchase that has not been confirmed teaches the customer to
 * trust it, which makes the next real failure worse.
 */
export function shouldCelebrate(outcome: PurchaseOutcome): boolean {
  return outcome.delivered;
}
