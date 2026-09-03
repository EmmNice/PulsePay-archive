/**
 * Turning a one-off bill purchase into a recurring one.
 *
 * ## When the subscription is created
 *
 * AFTER the purchase succeeds, never before. Two reasons, both learned from the shape of the
 * bill screens: the purchase can fail for a dozen reasons (wrong PIN, insufficient funds, a
 * provider outage), and a subscription created before it would leave the customer with a
 * monthly commitment for a payment that never happened. And the first cycle is the purchase
 * they just made — so the subscription's first due date is one interval away, not today, or
 * they would be charged twice within a minute.
 *
 * ## Why the first due date is computed here and not on the server
 *
 * It is not: the server owns `advanceDueDate` and re-derives every later cycle with it. This
 * only proposes the FIRST date, because only the client knows that a purchase just happened
 * — the create route cannot tell "start a month from the purchase I just made" from "start a
 * month from now" without being told.
 */

export type AutoRenewFrequency = 'weekly' | 'monthly';

/** What the server's `POST /api/subscriptions` expects for a delivering subscription. */
export interface AutoRenewPayload {
  name: string;
  amount: string;
  frequency: AutoRenewFrequency;
  nextPaymentDate: string;
  billerKind: 'airtime' | 'data' | 'cable' | 'electricity';
  billerParams: Record<string, string>;
}

/**
 * The next due date, one interval after the purchase just made.
 *
 * Month arithmetic is deliberately clamped rather than allowed to roll over: adding a month
 * to 31 January in plain JS gives 2 or 3 March, because `setMonth` overflows a short month.
 * A customer who buys on the 31st should renew on the 28th, not skip February entirely.
 */
export function firstRenewalDate(from: Date, frequency: AutoRenewFrequency): Date {
  const d = new Date(from.getTime());
  if (frequency === 'weekly') {
    d.setDate(d.getDate() + 7);
    return d;
  }
  const day = d.getDate();
  // Move to the 1st before shifting the month, so the shift cannot overflow.
  d.setDate(1);
  d.setMonth(d.getMonth() + 1);
  const lastDayOfTargetMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDayOfTargetMonth));
  return d;
}

/**
 * Build the create payload for an auto-renewing bill.
 *
 * Returns null when the inputs cannot describe a renewal — a zero amount, a missing biller
 * parameter — rather than posting a subscription the server will reject or, worse, accept and
 * then suspend on its first cycle. The server validates the same target again with
 * `resolveBillerTarget`; this is the cheap check that keeps a doomed request from being sent
 * at all.
 */
export function buildAutoRenewPayload(input: {
  billerKind: AutoRenewPayload['billerKind'];
  /** Human name for the subscription list. */
  name: string;
  amount: number;
  frequency: AutoRenewFrequency;
  params: Record<string, string | null | undefined>;
  /** The moment of the purchase this renewal follows. */
  purchasedAt?: Date;
}): AutoRenewPayload | null {
  if (!Number.isFinite(input.amount) || input.amount <= 0) return null;
  const name = input.name.trim();
  if (!name) return null;

  /*
   * Drop empty values rather than sending them. The server treats a blank string as a present
   * but unusable parameter and refuses the target, so posting `{ planId: "" }` would fail in a
   * way that reads as a bug rather than as a missing selection.
   */
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.params)) {
    const s = String(v ?? '').trim();
    if (s) params[k] = s;
  }

  // The minimum each biller needs to be deliverable at all. Mirrors the server's
  // `resolveBillerTarget`; the server remains the authority.
  const required: Record<AutoRenewPayload['billerKind'], string[]> = {
    airtime: ['network', 'phoneNumber'],
    data: ['network', 'phoneNumber', 'planId'],
    cable: ['provider', 'planName', 'smartcardNumber'],
    electricity: ['provider', 'meterNumber', 'meterType'],
  };
  for (const key of required[input.billerKind]) {
    if (!params[key]) return null;
  }

  return {
    name: name.slice(0, 120),
    // Two decimals as a string — the create route's regex is `^\d+(\.\d{1,2})?$`.
    amount: input.amount.toFixed(2),
    frequency: input.frequency,
    nextPaymentDate: firstRenewalDate(input.purchasedAt ?? new Date(), input.frequency).toISOString(),
    billerKind: input.billerKind,
    billerParams: params,
  };
}
