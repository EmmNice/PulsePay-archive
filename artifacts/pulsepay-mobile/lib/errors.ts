/**
 * Turning thrown errors into something a customer should actually read.
 *
 * This mirrors `pulsepay-web/src/lib/errors.ts` deliberately: the same backend
 * emits both clients' errors, so if the two diverge the same failure gets
 * described two different ways depending on which one a customer happens to be
 * holding. Support then cannot match a screenshot to a cause.
 *
 * It classifies rather than rewrites. Most backend messages are already written
 * for customers ("Insufficient balance", "Incorrect PIN") and blanket-replacing
 * them would make the product worse. The minority that leak internals get
 * replaced with plain language for that situation.
 *
 * It does NOT soften failures. A failure still reads as a failure.
 *
 * Kept free of `react-native` imports so it is unit-testable: React Native ships
 * Flow-typed source that the test runner's esbuild transform cannot parse, so
 * anything importing it becomes untestable.
 */

/** Signals that a string was written for a developer, not a customer. */
const INTERNAL_MARKERS: RegExp[] = [
  /\b\w+ (failed|error):/i,
  /\b(undefined|null|NaN)\b/,
  /\b[45]\d{2}\b\s*(status|response)/i,
  /\bECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN\b/,
  /\b(stack|traceback)\b/i,
  /\bat\s+\w+\s*\(/,
  /\b(SQL|syntax error|constraint|relation ".*" does not exist)/i,
  /\b(axios|fetch|TypeError|ReferenceError|SyntaxError)\b/,
  /request (id|reference) must be/i,
  /*
   * `Request failed (502)` — the string `lib/api.ts` builds when a response carried no readable
   * body. Customers were shown it verbatim on failed data and broadband purchases, because none
   * of the markers above match it: there is no colon after "failed", and the bare `(502)` is not
   * followed by "status" or "response".
   *
   * It is the worst possible thing to show for a bill payment. It names an HTTP code the customer
   * cannot act on and says nothing about the one question they have, which is where their money
   * is. Matching it here sends them to the context fallback instead — and for a debit, to
   * `isUnansweredByApi` below, which is more precise still.
   */
  /^request failed \(\d{3}\)$/i,
  /\bmust be between \d+ and \d+ characters\b/i,
  /^\s*\{[\s\S]*\}\s*$/,
  /<\/?[a-z][\s\S]*>/i,
];

export type ErrorContext =
  | 'generic'
  | 'transfer'
  | 'bill'
  | 'card'
  | 'kyc'
  | 'auth'
  | 'load'
  | 'support';

/**
 * What to say when a debit was sent and no answer came back.
 *
 * ## Why this cannot reuse the ordinary bill message
 *
 * A customer bought ₦200 of airtime and the screen never changed. The purchase had
 * SUCCEEDED — debited, delivered, `completed` in the ledger, 201 returned — but the response
 * was lost in transit. Had the request been bounded at the time, the app would have fallen
 * through to the generic bill copy and told them "if you were debited, the amount is
 * returned automatically", which was flatly false: they had been debited and the airtime had
 * been delivered.
 *
 * There are three possible states after a debit request is sent, not two — succeeded, failed,
 * and unknown — and a bank must never report the third as either of the first two. Guessing
 * "failed" invites a retry that debits twice; guessing "succeeded" hides a real failure. The
 * honest answer is to say what is and is not known, and to point at the ledger, which is the
 * one place that holds the truth.
 *
 * It deliberately does NOT tell the customer to try again. Retrying is exactly the wrong
 * instinct while the outcome is unknown.
 *
 * ── THE VOICE: PULSEPAY OWNS THE PAYMENT ─────────────────────────────────────
 *
 * This used to read: *"We sent your payment but did not get a confirmation back, so we cannot say
 * yet whether it went through. Do not try again."*
 *
 * Every clause of that is a bank describing itself as a courier. "We sent your payment" places
 * PulsePay outside the transaction; "did not get a confirmation back" tells the customer there is
 * an unnamed third party we are waiting on, which is our supply chain and none of their concern;
 * "we cannot say" is an admission of helplessness about their money; and "Do not try again" is an
 * instruction shouted at somebody who has done nothing wrong.
 *
 * No tier-1 bank talks like that. A transfer that has not settled reads "in progress" and the bank
 * carries the uncertainty on the customer's behalf.
 *
 * The honesty requirement is unchanged and is the reason the wording is careful rather than
 * confident: this must still NOT claim the payment succeeded, and must still not invite a retry.
 * "Completing", "confirming" and "no need to try again" achieve both — they are true of an unknown
 * outcome, they keep the ledger as the source of truth, and they remove the retry instinct by
 * making it unnecessary rather than forbidden.
 */
export const INDETERMINATE_DEBIT_MESSAGE =
  'Your payment is being completed and we are confirming it now. This usually takes a few ' +
  'moments — your transaction history will show the final status, so there is no need to try again.';

/**
 * Did this request fail below HTTP — a timeout, an abort, or a dropped connection?
 *
 * The distinction matters only for money. For a read it is just an error; for a debit it is
 * the difference between "declined" and "we do not know", and those must not share a message.
 * An `ApiError` is excluded by definition: it means the server answered, so the outcome is
 * known even when it is a failure.
 */
export function isTransportFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  /*
   * Duck-typed on `status` rather than `instanceof ApiError`, because `lib/api.ts` imports
   * this module and importing it back would make the cycle real. An error carrying an HTTP
   * status came FROM the server, so the outcome is known even when it is a failure — which is
   * the only property being tested here.
   */
  if (typeof (err as { status?: unknown }).status === 'number') return false;
  // `AbortError` is what our own timeout raises; the rest are React Native's fetch surface.
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    /network request failed|timed? ?out|aborted|connection/i.test(err.message)
  );
}

/**
 * Did a gateway answer instead of our API?
 *
 * ## Why a 502 is not automatically a decline
 *
 * Our bill routes DO return 502, and when they do the body is ours and says exactly what
 * happened: `{ message: "Data bundle could not be delivered. You have been refunded.",
 * refunded: true }`. That is a known outcome and `toUserMessage` shows it as written.
 *
 * A 502 can also come from the infrastructure in front of the API — a proxy that gave up, a
 * process that restarted mid-request. Then the body is an HTML error page, `readBody` in
 * `lib/api.ts` discards it as unparseable, and the error arrives with a status but no message,
 * no error and no code. Our API never does that on a 5xx.
 *
 * The two cases are indistinguishable by status code and completely different in meaning. The
 * first says the vend failed and the wallet was put back. The second says nothing at all: the
 * request may have debited, vended, and completed before the answer was lost. That is the same
 * three-state problem `INDETERMINATE_DEBIT_MESSAGE` exists for, arriving one layer higher up.
 *
 * Deliberately narrow — 502, 503 and 504 are the statuses a gateway emits on its own behalf. A
 * 500 comes from our own handler, which always sends a body, so a bodyless 500 is a bug to fix
 * rather than an outcome to describe. Duck-typed for the same reason as `isTransportFailure`:
 * importing `ApiError` from here would close an import cycle.
 */
export function isUnansweredByApi(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; data?: Record<string, unknown> };
  if (e.status !== 502 && e.status !== 503 && e.status !== 504) return false;
  const body = e.data ?? {};
  // Any one of these means our API wrote the response, so the outcome is known.
  return (
    typeof body.message !== 'string' &&
    typeof body.error !== 'string' &&
    typeof body.code !== 'string'
  );
}

/**
 * Is the outcome of a money-moving request genuinely unknown?
 *
 * The predicate the debit screens should branch on. `isTransportFailure` alone was not enough:
 * it covers a request that never got an HTTP response, but not one that got a response from
 * something other than our API, and both leave the customer's balance in the same unknown
 * state. A screen that handles only the first shows "Request failed (502)" for the second.
 */
export function isIndeterminateOutcome(err: unknown): boolean {
  return isTransportFailure(err) || isUnansweredByApi(err);
}

const FALLBACKS: Record<ErrorContext, string> = {
  generic: 'Something went wrong on our side. Please try again in a moment.',
  transfer:
    'We could not complete this transfer. No money has left your account. Please try again.',
  /*
   * Only for a payment the SERVER refused. The bill routes auto-refund a failed delivery, so
   * the refund promise is true here — but it is a lie for a request whose outcome we never
   * learned, and that case now has its own message below. Saying "you were refunded" to
   * somebody whose purchase actually completed is worse than saying nothing.
   */
  /*
   * First person, and no mention of anybody else. Was "If you were debited, the amount is returned
   * automatically" — which hedges on whether the customer's own money left their own account, a fact
   * PulsePay knows and they should never be asked to guess at.
   */
  bill: 'We could not complete this payment, and anything debited has been returned to your wallet.',
  card: 'We could not complete that card action. Please try again in a moment.',
  kyc: 'We could not verify your details right now. Please check the information and try again.',
  auth: 'We could not sign you in. Please check your details and try again.',
  load: 'We could not load this. Check your connection and try again.',
  support:
    'We could not complete that just now. Your case is safe — please try again in a moment.',
};

const CODE_MESSAGES: Record<string, string> = {
  PIN_REQUIRED: 'Enter your Payment PIN to authorise this transaction.',
  PIN_INVALID: 'That Payment PIN is incorrect.',
  WRONG_PIN: 'That Payment PIN is incorrect.',
  PIN_LOCKED:
    'Your Payment PIN is locked after too many incorrect attempts. Contact support to unlock it.',
  INSUFFICIENT_FUNDS: 'You do not have enough balance for this transaction.',
  OTP_EXPIRED: 'That code has expired. Request a new one.',
  CARD_DETAILS_UNAVAILABLE:
    'Card details cannot be shown right now. Please try again shortly.',
  KYC_REQUIRED: 'Verify your identity to use this feature.',
  DUPLICATE_TRANSACTION:
    'This looks like a repeat of a transaction you just made. Check your history before trying again.',
  RATE_LIMITED: 'Too many attempts. Please wait a moment and try again.',
  ACCOUNT_LOCKED:
    'Money-out transactions are paused after too many incorrect PIN attempts. You can still sign in and view your balance.',
  STEP_UP_REQUIRED:
    'Confirm your PIN to continue — you have been away for a few minutes.',
  /*
   * Request signing rejected the money-moving request. For a customer this is not
   * "try again" — the retry sends the same missing/mismatched signature and fails
   * identically. The one action that fixes it is a fresh sign-in, which re-issues
   * this device's signing secret. Both the "no signature" and "wrong signature"
   * codes get the same instruction because the customer's correct response to
   * either is the same.
   */
  SIGNATURE_REQUIRED:
    'We could not verify this device. Please sign out and sign in again to re-secure it, then try once more.',
  SIGNATURE_INVALID:
    'We could not verify this device. Please sign out and sign in again to re-secure it, then try once more.',
};

/**
 * Codes whose server message is allowed through verbatim.
 *
 * They carry figures only the server knows — hours remaining on a hold, how much
 * of an hourly allowance is left. Adding them to CODE_MESSAGES would replace that
 * detail with static copy, because a code match short-circuits before the message
 * is examined.
 */
export const DYNAMIC_MESSAGE_CODES = [
  'TRANSFERS_RESTRICTED',
  'TRANSFER_HOLD_ACTIVE',
  /* Carries the naira still owed on a reversed card withdrawal. */
  'RECOVERY_RESTRICTED',
  /* Carries which currency the card is actually held in. */
  'CURRENCY_MISMATCH',
  /* Both explain a specific withdrawal's state; static copy would lose the detail. */
  'WITHDRAWAL_ALREADY_PENDING',
  'WITHDRAWAL_UNDER_REVIEW',
  'PROCEEDS_TOO_SMALL',
  'CARD_FROZEN',
  'VELOCITY_HOURLY_COUNT_EXCEEDED',
  'VELOCITY_HOURLY_AMOUNT_EXCEEDED',
  'VELOCITY_DAILY_COUNT_EXCEEDED',
  'INVALID_CREDENTIALS',
] as const;

function looksInternal(message: string): boolean {
  return INTERNAL_MARKERS.some((re) => re.test(message));
}

function unwrap(error: unknown): { message: string; code?: string } {
  if (!error) return { message: '' };
  if (typeof error === 'string') return { message: error };

  const e = error as Record<string, any>;
  const code =
    typeof e.code === 'string'
      ? e.code
      : typeof e.data?.code === 'string'
        ? e.data.code
        : typeof e.body?.code === 'string'
          ? e.body.code
          : undefined;

  let message =
    (typeof e.message === 'string' && e.message) ||
    (typeof e.data?.message === 'string' && e.data.message) ||
    '';
  message = message.replace(/^\s*[45]\d{2}\s*[:-]\s*/, '').trim();

  if (message.startsWith('{')) {
    try {
      const parsed = JSON.parse(message);
      if (typeof parsed?.message === 'string') message = parsed.message;
    } catch {
      /* leave as-is; looksInternal will catch it */
    }
  }

  return { message, code };
}

export function toUserMessage(
  error: unknown,
  context: ErrorContext = 'generic',
): string {
  const { message, code } = unwrap(error);

  if (code && CODE_MESSAGES[code]) return CODE_MESSAGES[code];
  if (!message) return FALLBACKS[context];
  if (message.length > 180) return FALLBACKS[context];
  if (looksInternal(message)) return FALLBACKS[context];

  return message;
}

/**
 * The sentence to put on the PIN keypad, attempts included.
 *
 * ## Why the count has to be in the message
 *
 * `attemptsLeft` was captured into its own `useState` on airtime, data, electricity and cable —
 * and never read. Four screens stored the single most consequential number on the screen and
 * dropped it: the account locks for 24 hours after the fourth wrong PIN, and a customer on their
 * last try saw the same flat "That Payment PIN is incorrect." as on their first.
 *
 * It had a second effect nobody would predict. `CheckoutSheet` cleared its PIN boxes when the
 * error STRING changed, and `WRONG_PIN` resolves to a constant sentence — so a second consecutive
 * wrong PIN changed nothing, the boxes stayed full, and the keypad refused further input.
 * `broadband.tsx` was the only screen that appended the count, which made its message differ each
 * time, which is why broadband alone never locked up. The sheet no longer depends on the copy for
 * that, but the coincidence is why this is one shared function rather than a fifth hand-written
 * variant.
 *
 * ## Why it lives here and not next to `describePinOutcome`
 *
 * `lib/pinOutcome.ts` imports `ApiError` from `lib/api.ts`, which reaches React Native — whose
 * Flow-typed source the test runner cannot parse, so nothing importing it is unit-testable. See
 * this file's header: staying free of those imports is the whole reason this module is testable,
 * and copy is exactly what belongs in it.
 *
 * The parameter is structural rather than `PinOutcome` for the same reason: it needs two fields,
 * so requiring the type would reintroduce the import it exists to avoid.
 */
export function pinErrorText(outcome: { message: string; attemptsLeft: number | null }): string {
  if (outcome.attemptsLeft === null) return outcome.message;
  /*
   * Zero adds nothing, deliberately. The server returns ACCOUNT_LOCKED once no attempts remain —
   * that carries its own copy and closes the keypad — so reaching here with zero would mean the
   * two disagree, and counting down to a lock that has already been applied is worse than silence.
   */
  if (outcome.attemptsLeft <= 0) return outcome.message;
  const tries = outcome.attemptsLeft === 1 ? 'try' : 'tries';
  return `${outcome.message} ${outcome.attemptsLeft} ${tries} left.`;
}

/** Logs the real error and returns the safe string, so detail is never lost. */
export function reportError(
  error: unknown,
  context: ErrorContext = 'generic',
  where?: string,
): string {
  console.error(`[${where ?? context}]`, error);
  return toUserMessage(error, context);
}
