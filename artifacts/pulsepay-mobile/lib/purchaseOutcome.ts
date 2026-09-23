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
  /**
   * The human description of the thing bought — "₦200 Glo airtime", "1.5GB · 30 days".
   *
   * Carried on the outcome so the result screen can RE-DESCRIBE the purchase when polling
   * resolves it, without every screen having to pass `what` twice. `describePurchaseOutcome` is
   * the only thing that builds a `PurchaseOutcome`, so this is always populated.
   */
  what: string;
}

/**
 * Ledger statuses that will never change again.
 *
 * `processing` is the one that matters by its absence: it is the state a bill sits in while a
 * provider decides, and the state the result screen has to keep watching.
 */
const TERMINAL_LEDGER_STATUSES = ['completed', 'refunded', 'failed'] as const;

export function isTerminalLedgerStatus(status: string | null | undefined): boolean {
  return TERMINAL_LEDGER_STATUSES.includes(String(status ?? '').toLowerCase() as never);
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
    tone: 'pending',
    title: 'Transaction not completed',
    body: `${what} could not be completed. Your wallet has been refunded in full. No further action is required.`,
    showHistoryHint: true,
    what,
  };
}

/**
 * Re-describe a purchase once the LEDGER has resolved it, or `null` while it has not.
 *
 * ## Why this cannot just call `describePurchaseOutcome`
 *
 * Because `providerStatus` means two different things depending on which endpoint answered, and
 * they are not interchangeable:
 *
 *   `POST /api/cable/pay`        → `providerStatus` is `"delivered" | "pending"`. The route
 *                                  SYNTHESISES it and spreads it over the row, so the raw column
 *                                  value is deliberately overwritten (`billPurchaseResponse`).
 *   `GET /api/transactions/:id`  → `providerStatus` is the PROVIDER'S OWN WORDS, straight from
 *                                  the `provider_status` column — "TRANSACTION SUCCESSFUL",
 *                                  "PAY declined: FAILED", or null.
 *
 * Same key, same casing, completely different vocabulary. Handing a polled row to
 * `describePurchaseOutcome` would compare "TRANSACTION SUCCESSFUL" against `'delivered'`, fail to
 * match, and report a delivered vend as still in progress — a silent, permanent downgrade that no
 * type would catch, since both are strings.
 *
 * So this reads `status` and nothing else. That is also the more trustworthy signal: the ledger
 * reaches `completed` only when a provider confirmed delivery, and `refunded` only when the money
 * is actually back.
 *
 * Returning `null` rather than a pending outcome is what lets the caller distinguish "resolved,
 * here is the answer" from "still waiting, keep the screen as it is".
 */
export function describeResolvedOutcome(
  what: string,
  ledgerStatus: string | null | undefined,
): PurchaseOutcome | null {
  const ledger = String(ledgerStatus ?? '').toLowerCase();
  if (ledger === 'completed') return deliveredOutcome(what);
  if (ledger === 'refunded' || ledger === 'failed') return refundedOutcome(what);
  return null;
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


/**
 * A refunded bill, as a clean outcome for the result screen — or `null` if the error is not one.
 *
 * ## Why this exists
 *
 * A vend the provider could not complete (or a product with no provider mapped) is answered by the
 * bill routes with `409 { refunded: true, message }`: the wallet is already reversed, so nothing was
 * charged. `api.post` throws that as an `ApiError`, and without this the screens dropped it into
 * their generic error branch — `setStep('form'); setError(message)` — which paints the message on
 * the FORM, behind the PIN keypad the customer is still looking at. Reported exactly that way: "I
 * only saw it after I left the PIN screen." Routing it here puts it on the SAME clean result screen
 * a success uses, so the customer sees the answer where they are.
 *
 * Narrow by construction: only a `409` carrying `refunded: true`. A wrong PIN (also a 4xx) is left
 * to `describePinOutcome`, and a transport failure to `isIndeterminateOutcome` — this must run after
 * the first and before the second.
 *
 * The server's own sentence is preferred when present (it distinguishes "we cannot process airtime
 * just yet" from "your bank declined"), falling back to the generic refunded copy.
 */
export function describeRefundedError(err: unknown, what: string): PurchaseOutcome | null {
  const e = err as { status?: unknown; data?: Record<string, unknown> } | null;
  if (!e || e.status !== 409) return null;
  const data = e.data ?? {};
  if (data.refunded !== true) return null;
  const serverMessage =
    typeof data.message === "string" && data.message.trim() ? data.message.trim() : null;
  const outcome = refundedOutcome(what);
  return serverMessage ? { ...outcome, body: serverMessage } : outcome;
}
