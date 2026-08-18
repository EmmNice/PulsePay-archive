/**
 * Checkout logic — the decisions that cost money if they are wrong.
 *
 * THE ONE THAT MATTERS MOST: `amountToSend`.
 *
 *   A dynamic virtual account is quoted FEE-INCLUSIVE by the provider. A ₦5,000 payment is
 *   collected as ₦5,102, and the provider matches the inflow against ₦5,102. Showing the
 *   payer the payment's face amount produces an underpayment, which the provider
 *   auto-reverses — the merchant sees a failed collection and the payer watches money leave
 *   and come back.
 *
 *   So the figure a payer is told to send comes from `transfer.amountToTransfer`, NEVER from
 *   `checkout.amount`. `amountToSend` is the only way this app reads that figure, and the
 *   test file asserts it returns the transfer amount even when the two differ. The face
 *   amount is still shown, labelled as the order total, because a payer comparing the
 *   checkout to their invoice needs to see it — but it is never the "send this" number.
 */

/** The public checkout view, exactly as `GET /v1/checkout/:paymentId` returns it. */
export interface CheckoutTransfer {
  readonly accountNumber: string;
  readonly bankName: string;
  readonly accountName: string | null;
  /** THE FEE-INCLUSIVE FIGURE. What the payer must actually send. */
  readonly amountToTransfer: number;
  readonly currency: string;
  readonly expiresAt: string | null;
}

export interface CheckoutView {
  readonly id: string;
  readonly status: string;
  readonly merchantName: string;
  /** The order total, for the payer's reference. NOT what they should send. */
  readonly amount: number;
  readonly currency: string;
  readonly description: string | null;
  readonly expiresAt: string | null;
  /** Absent once the payment is terminal, so a paid checkout shows no account details. */
  readonly transfer: CheckoutTransfer | null;
}

export interface CheckoutResponse {
  readonly checkout: CheckoutView;
}

/**
 * What the payer must actually transfer, in integer minor units.
 *
 * Returns `null` when there is nothing to pay — a terminal payment has no `transfer`, and a
 * checkout with no transfer instructions must show no amount to send rather than falling back
 * to the order total, which would be the exact underpayment bug described above.
 */
export function amountToSend(checkout: CheckoutView): number | null {
  return checkout.transfer?.amountToTransfer ?? null;
}

/**
 * Whether the fee-inclusive figure differs from the order total.
 *
 * Drives an explanatory line, because a payer told to send ₦5,102 for a ₦5,000 order will
 * otherwise assume they are being overcharged and abandon the payment.
 */
export function hasTransferSurcharge(checkout: CheckoutView): boolean {
  const send = amountToSend(checkout);
  return send !== null && send !== checkout.amount;
}

/** The difference the payer is being asked to cover, or null when there is none. */
export function surchargeMinor(checkout: CheckoutView): number | null {
  const send = amountToSend(checkout);
  if (send === null || send === checkout.amount) return null;
  return send - checkout.amount;
}

export type CheckoutPhase = "awaiting_payment" | "verifying" | "paid" | "closed" | "failed";

/**
 * Which of the five payer-facing phases this checkout is in.
 *
 * `verifying` is deliberately distinct from both `awaiting_payment` and `failed`. It is the
 * state where the payer has sent money and the provider outcome is not yet established, and
 * the backend refuses to call that either a success or a failure. Telling the payer it failed
 * invites a second payment; telling them it succeeded is a lie. "We are confirming this" is
 * the honest answer, and it needs its own phase to be renderable.
 */
export function checkoutPhase(checkout: CheckoutView): CheckoutPhase {
  switch (checkout.status) {
    case "succeeded":
      return "paid";
    case "processing":
      return "verifying";
    case "failed":
      return "failed";
    case "cancelled":
    case "expired":
    case "abandoned":
      return "closed";
    case "initialized":
    case "pending":
      /*
       * Still open — but only if there are instructions to act on. An open payment whose
       * transfer details are missing (an account that could not be issued) is closed as far
       * as the payer is concerned: there is nowhere to send money.
       */
      return checkout.transfer ? "awaiting_payment" : "closed";
    default:
      // An unrecognised status must not render as payable. Failing closed here means the
      // worst case is a payer who has to refresh, not one who pays into a void.
      return "closed";
  }
}

/**
 * Whether to keep polling for an outcome.
 *
 * Polling is a GET and changes nothing, so it is safe — but it must STOP once the payment is
 * terminal, or an abandoned tab hammers the API forever. Only the two non-terminal phases
 * poll.
 */
export function shouldPoll(phase: CheckoutPhase): boolean {
  return phase === "awaiting_payment" || phase === "verifying";
}

/**
 * How long to wait before the next poll, in milliseconds.
 *
 * Backs off as the wait lengthens: a bank transfer can take minutes, and a fixed 3-second
 * poll for ten minutes is 200 pointless requests. Verification is quick, so it polls faster
 * than the wait-for-transfer phase.
 */
export function pollDelayMs(phase: CheckoutPhase, elapsedMs: number): number {
  if (phase === "verifying") return 3_000;
  if (elapsedMs < 60_000) return 5_000;
  if (elapsedMs < 5 * 60_000) return 10_000;
  return 20_000;
}

/** Whether the checkout's own expiry has passed, given the current time. */
export function isExpired(checkout: CheckoutView, now: Date): boolean {
  const expiry = checkout.transfer?.expiresAt ?? checkout.expiresAt;
  if (!expiry) return false;
  const at = new Date(expiry).getTime();
  return Number.isFinite(at) && at <= now.getTime();
}
