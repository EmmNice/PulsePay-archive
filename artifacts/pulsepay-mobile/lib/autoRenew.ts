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

/**
 * The intervals the auto-renew toggle offers.
 *
 * A subset of the server's `SUPPORTED_FREQUENCIES`: `daily` and `yearly` are advanceable and
 * readable, but neither is an interval a cable bouquet or a meter top-up actually falls on, and
 * offering six chips where four will do makes the common choice harder to find.
 *
 * The two middle values were the reported gap — "some people may want to set a few days before
 * their current expires, weeks like 2 week 3 week."
 */
export const AUTO_RENEW_FREQUENCIES = ['weekly', 'every_2_weeks', 'every_3_weeks', 'monthly'] as const;

export type AutoRenewFrequency = (typeof AUTO_RENEW_FREQUENCIES)[number];

/** How many whole days each interval covers, for the ones that are a fixed number of days. */
const INTERVAL_DAYS: Partial<Record<AutoRenewFrequency, number>> = {
  weekly: 7,
  every_2_weeks: 14,
  every_3_weeks: 21,
};

/**
 * Whether the first payment is taken today or on the first renewal date.
 *
 * `now` is the original behaviour: buy this bill today and repeat it. `later` creates the standing
 * instruction and takes nothing today — the thing customers were asking for and could not do.
 */
export type AutoRenewStartMode = 'now' | 'later';

/**
 * The kinds the server will actually SCHEDULE.
 *
 * Mirrors `SUBSCRIPTION_CREATABLE_KINDS` in api-server/src/subscriptions/billerTarget.ts, which
 * is deliberately narrower than the kinds it can BILL — existing airtime and data schedules stay
 * readable and cancellable, but no new one can be created.
 *
 * Declared here, and used as the type of `billerKind` below, because the previous arrangement
 * failed silently in the worst possible way: the airtime and data screens offered a "Repeat
 * automatically" switch, posted `billerKind: 'airtime'`, and the create route answered
 * 400 KIND_NOT_SCHEDULABLE — into an empty `catch {}`. The customer flipped the switch, paid,
 * was told nothing, and no subscription existed. Making the union narrow turns that into a
 * compile error at the call site instead of a promise broken at runtime.
 */
export const AUTO_RENEW_SCHEDULABLE_KINDS = ['cable', 'electricity'] as const;

export type AutoRenewKind = (typeof AUTO_RENEW_SCHEDULABLE_KINDS)[number];

/** What the server's `POST /api/subscriptions` expects for a delivering subscription. */
export interface AutoRenewPayload {
  name: string;
  amount: string;
  frequency: AutoRenewFrequency;
  nextPaymentDate: string;
  billerKind: AutoRenewKind;
  billerParams: Record<string, string>;
}

/**
 * The interval as a phrase that completes "we'll debit ₦X …".
 *
 * One function rather than a ternary at each call site: there are four intervals now and three
 * screens that describe them, and a ternary that only knew about two is exactly how "every 2 weeks"
 * would have rendered as "every month" on the confirmation while the schedule was correct.
 */
export function cadencePhrase(frequency: AutoRenewFrequency): string {
  switch (frequency) {
    case 'weekly':
      return 'every week';
    case 'every_2_weeks':
      return 'every 2 weeks';
    case 'every_3_weeks':
      return 'every 3 weeks';
    case 'monthly':
    default:
      return 'every month';
  }
}

/** The short form for a button — "weekly", "every 2 weeks", "monthly". */
export function cadenceShort(frequency: AutoRenewFrequency): string {
  return frequency === 'monthly' ? 'monthly' : cadencePhrase(frequency).replace('every week', 'weekly');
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

  /*
   * The day-based intervals, which need no clamping: `setDate` past the end of a month rolls over
   * correctly. Only the monthly case below can overflow a short month.
   */
  const days = INTERVAL_DAYS[frequency];
  if (days !== undefined) {
    d.setDate(d.getDate() + days);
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
  billerKind: AutoRenewKind;
  /** Human name for the subscription list. */
  name: string;
  amount: number;
  frequency: AutoRenewFrequency;
  params: Record<string, string | null | undefined>;
  /** The moment of the purchase this renewal follows. */
  purchasedAt?: Date;
  /**
   * An explicit first payment date, chosen by the customer, which overrides the computed one.
   *
   * ## Why this exists
   *
   * The first date used to be derived entirely from the interval — one week or one month after the
   * purchase — and that is wrong for the commonest reason anyone schedules a bill: their current
   * subscription expires on a particular day and they want the money to move shortly before it.
   * Reported as "some people may want to set a few days before their current expires".
   *
   * The server has always accepted a free `nextPaymentDate`; only the client insisted on computing
   * it. So this is the field that was missing rather than a capability that had to be built.
   */
  firstPaymentAt?: Date | null;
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

  /*
   * Belt and braces behind the type.
   *
   * `AutoRenewKind` already makes an unschedulable kind a compile error, but this module is
   * also reachable from JS callers and from a future screen written against a widened union.
   * The server answers KIND_NOT_SCHEDULABLE either way; refusing here keeps a request that
   * cannot succeed from being sent at all.
   */
  if (!(AUTO_RENEW_SCHEDULABLE_KINDS as readonly string[]).includes(input.billerKind)) {
    return null;
  }

  // The minimum each biller needs to be deliverable at all. Mirrors the server's
  // `resolveBillerTarget`; the server remains the authority.
  const required: Record<AutoRenewKind, string[]> = {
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
    /*
     * The customer's chosen date wins. Falling back to the computed one keeps every existing caller
     * behaving exactly as before, which is what makes the picker additive rather than a change to
     * the flows that do not use it.
     */
    nextPaymentDate: (
      input.firstPaymentAt ?? firstRenewalDate(input.purchasedAt ?? new Date(), input.frequency)
    ).toISOString(),
    billerKind: input.billerKind,
    billerParams: params,
  };
}


/**
 * The first renewal date, as a date a person can read — "8 October".
 *
 * ## Why the toggle has to name it
 *
 * The reported complaint was "if I try to put automatic subscription for next month it doesn't
 * work instead I pay immediately". Both halves of that sentence were true at once, and only one
 * of them was a bug. The subscription was silently never created (that was the bug), and the
 * payment on screen really is taken today — because auto-renew rides on a purchase the customer
 * is already making, and the repeat begins one interval LATER.
 *
 * The old copy, "We'll debit ₦X from your wallet every month", never said when the first
 * automatic one lands, so "every month" read as "instead of now" rather than "again from next
 * month". Naming the date makes the two payments visibly distinct, which is the difference
 * between a customer who understands what they agreed to and a customer who believes they were
 * charged for something they scheduled.
 *
 * Formatted in Lagos time. A renewal date shown a day out because the device rendered a UTC
 * instant in a different zone is the kind of small wrongness that makes people distrust the
 * whole figure.
 */
export function describeFirstRenewal(from: Date, frequency: AutoRenewFrequency): string {
  const d = firstRenewalDate(from, frequency);
  return d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'long',
    timeZone: 'Africa/Lagos',
  });
}


/**
 * A date as a person reads it — "12 October". Lagos time, like `describeFirstRenewal`.
 *
 * Separate from `describeFirstRenewal` because that one COMPUTES a date from an interval and this one
 * merely formats a date somebody already chose. Collapsing them would mean passing a frequency in
 * order to format a date the frequency has nothing to do with.
 */
export function describeDate(date: Date): string {
  return date.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', timeZone: 'Africa/Lagos' });
}

/**
 * Create the subscription behind the auto-renew toggle, WITH the authorisation the create
 * route requires.
 *
 * ## The bug this function exists to end
 *
 * `POST /api/subscriptions` sits behind `requirePinForDebit`, exactly like the bill routes do.
 * The bill screens learned that the hard way — app/electricity.tsx still carries the note "This
 * screen had none, so every purchase was refused" — and then the auto-renew call was written
 * without it and made the identical mistake one layer down:
 *
 *   api.post('/api/subscriptions', payload)   // no pin, no grant
 *
 * `checkPinForDebit` reaches step 4, "a PIN exists but none was supplied", and answers
 * 400 PIN_REQUIRED. Every single time. And the call site wrapped it in `catch {}` on the
 * reasoning that a failed repeat must not be reported as a failed purchase — which was sound,
 * and which turned a 100% failure rate into something invisible. No customer who ever switched
 * on "Repeat automatically" got a subscription, on any screen, and none of them were told.
 * That is the whole of "subscription is not connected properly".
 *
 * ## Why the credential is re-presented rather than inherited
 *
 * A standing mandate is a second, larger permission than the one-off purchase it follows: it
 * authorises debits on dates nobody is present for. The server is right to demand proof for it
 * on its own terms, and there is no session-level "recently proved a PIN" shortcut to lean on —
 * `requirePinForDebit` always wants a PIN or a live grant.
 *
 *   • PIN customers: the same PIN is presented again. It is correct (the purchase just
 *     succeeded with it) so it costs no attempt from the lockout budget.
 *   • Biometric customers: a grant is single-use and was destroyed by the purchase, so a fresh
 *     one is minted. That raises a second OS prompt — named for what it authorises, not for the
 *     payment already made — which is the honest cost of a separate standing permission. The
 *     alternative is silently no subscription, which is what we are fixing.
 *
 * Never throws. The purchase has already gone through; the caller gets an outcome to SHOW,
 * which is the other half of the fix — `catch {}` is what made this undiagnosable.
 */
export type AutoRenewSetupResult =
  | { ok: true }
  /**
   * `reason` is customer-facing. `notAuthorised` covers a cancelled biometric prompt: the
   * purchase stands, only the repeat was not set up.
   */
  | { ok: false; reason: string };

export async function createAutoRenewSubscription(input: {
  payload: AutoRenewPayload;
  /** The PIN the mandate was authorised with. */
  pin?: string;
  /**
   * A biometric grant that has NOT been spent yet.
   *
   * Set on the schedule-only path, where the customer authorises the mandate directly and
   * nothing else has consumed the nonce. Left unset on the purchase path, where the grant went
   * to the payment and a fresh one has to be minted — see `mintGrant`.
   */
  biometricAuthorization?: string;
  /** Raises a fresh biometric prompt when no credential is available. Injected for testing. */
  mintGrant: (amount: number, prompt: string) => Promise<string | null>;
  post: (body: Record<string, unknown>) => Promise<unknown>;
}): Promise<AutoRenewSetupResult> {
  const { payload, pin, mintGrant, post } = input;
  const amount = parseFloat(payload.amount);

  let biometricAuthorization: string | null = input.biometricAuthorization ?? null;
  if (!pin && !biometricAuthorization) {
    /*
     * Bound to the SAME amount the request carries, because the server re-checks it: a grant
     * minted for one figure does not authorise another. `payload.amount` is that figure.
     */
    biometricAuthorization = await mintGrant(
      amount,
      'Confirm the repeating payment you just set up',
    );
    if (!biometricAuthorization) {
      return {
        ok: false,
        reason:
          'Your payment went through, but the repeat was not set up because it was not confirmed.',
      };
    }
  }

  try {
    await post({
      ...payload,
      ...(pin ? { pin } : {}),
      ...(biometricAuthorization ? { biometricAuthorization } : {}),
    });
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: 'Your payment went through, but we could not set up the repeat.',
    };
  }
}
