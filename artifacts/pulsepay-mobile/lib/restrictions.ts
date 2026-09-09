/**
 * What the app should DO when the backend refuses a money operation.
 *
 * `toUserMessage` in `lib/errors.ts` answers "what do we say". This answers "what
 * happens next", which is a different question with a different failure mode. The
 * backend has around 176 error codes and roughly a third of them can come back
 * from a transfer. Handling them as one undifferentiated "something went wrong"
 * produces the worst possible outcome for the two cases that matter most:
 *
 *   • `PAYMENT_OUTCOME_UNCONFIRMED` means the debit may already have happened and
 *     we do not yet know. Offering a "Try again" button there invites a customer
 *     to send the same money twice.
 *   • `DUPLICATE_TRANSACTION` / `IDEMPOTENCY_KEY_REUSED` mean the opposite: the
 *     backend has already absorbed this exact attempt, so treating it as a
 *     failure makes a customer chase a transfer that has in fact gone through.
 *
 * Both look like generic 4xx/5xx errors if you only read the message.
 *
 * Deliberately free of `react-native` and `expo-*` imports so it can be unit
 * tested — RN's Flow-typed source cannot be parsed by the test transform.
 */

export type RestrictionAction =
  /** Send them to KYC. The operation is unavailable until a tier is reached. */
  | 'verify-identity'
  /** They have no transaction PIN yet. Send them to PIN setup. */
  | 'set-pin'
  /** Re-authenticate in place (PIN or biometrics), then the original call again. */
  | 'step-up'
  /** Refused for risk/compliance. Retrying is pointless and looks like evasion. */
  | 'blocked'
  /** A ceiling was hit. It clears with time; show when. */
  | 'wait'
  /** Already applied. Send them to history rather than letting them retry. */
  | 'already-done'
  /** Outcome genuinely unknown. Must NOT offer a naive retry. */
  | 'unconfirmed'
  /** Recipient is a PulsePay account; the internal rail should have been used. */
  | 'use-internal-rail'
  /**
   * Confirmed NOT to have happened. The provider refused the request outright, no
   * money left, and the debit is queued to be returned.
   *
   * The opposite of `unconfirmed`, and it needs its own action for the same reason
   * that one does: both arrive as a 5xx, and the honest sentence for each is the
   * dangerous sentence for the other. "Nothing moved" must not be said about a
   * payout that might be in flight, and "we are still checking" must not be said
   * about one we have already confirmed dead — the second wording sends a customer
   * to their history to watch for a transfer that is never going to appear.
   */
  | 'not-sent'
  /** Transient. A retry is reasonable. */
  | 'retry';

export interface Restriction {
  code?: string;
  action: RestrictionAction;
  /** Tier required, when the backend states one (`KYC_TIER_REQUIRED`). */
  requiredTier?: number;
  /** True when showing a retry affordance is safe. */
  retryable: boolean;
  /**
   * True when money may already have moved. The UI must say so and point at
   * history instead of implying nothing happened.
   */
  mayHaveMoved: boolean;
}

const VERIFY_IDENTITY = new Set([
  'KYC_REQUIRED',
  'KYC_TIER_REQUIRED',
  'BVN_MISSING',
  'EMAIL_NOT_VERIFIED',
  'VERIFY_CONTACTS_FIRST',
  'ONBOARDING_INCOMPLETE',
  'PHONE_MISSING',
  'WALLET_NOT_PROVISIONED',
  'PAYOUT_ACCOUNT_NOT_PROVISIONED',
]);

const SET_PIN = new Set(['PIN_SETUP_REQUIRED', 'PIN_REQUIRED']);

const STEP_UP = new Set([
  'STEP_UP_REQUIRED',
  'SESSION_IDLE_EXPIRED',
  'FACIAL_VERIFICATION_REQUIRED',
  'ACKNOWLEDGEMENT_REQUIRED',
  'TERMS_NOT_ACCEPTED',
]);

/**
 * Retrying these is not just useless, it is counter-productive: repeated attempts
 * against a compliance or fraud block are themselves a signal, and a customer
 * hammering a button can escalate a temporary review into a harder restriction.
 */
const BLOCKED = new Set([
  'TRANSFERS_RESTRICTED',
  'TRANSFER_HOLD_ACTIVE',
  'COMPLIANCE_BLOCKED',
  'TRANSACTION_BLOCKED_RISK',
  'FRAUD_CONFIRMED',
  'RISK_RATING_HIGH',
  'ACCOUNT_LOCKED',
  'LOGIN_BLOCKED',
  'STRUCTURING',
  'CARD_PIN_LOCKED',
  'SERVICE_DISABLED',
  'FX_DISABLED',
  'MAINTENANCE',
  'DELETION_BLOCKED',
  'CARD_TERMINATED',
  'CARD_NOT_USABLE',
  'CARD_FROZEN',
  /*
   * An outstanding reversed-withdrawal debt. BLOCKED rather than WAIT: waiting does not
   * clear it — adding funds does — and the server's message says so, so it is in
   * DYNAMIC_MESSAGE_CODES too and reaches the customer with the actual amount owed.
   */
  'RECOVERY_RESTRICTED',
  /*
   * An indeterminate withdrawal. Explicitly NOT retryable: the issuer may already have
   * moved the money, so inviting a retry is the one instruction that could cost the
   * customer twice.
   */
  'WITHDRAWAL_UNDER_REVIEW',
]);

const WAIT = new Set([
  'VELOCITY_EXCEEDED',
  'VELOCITY_AMOUNT',
  'VELOCITY_COUNT',
  'VELOCITY_HOURLY_AMOUNT_EXCEEDED',
  'VELOCITY_HOURLY_COUNT_EXCEEDED',
  'VELOCITY_DAILY_COUNT_EXCEEDED',
  'RATE_LIMITED',
  'TOO_MANY_ATTEMPTS',
  'KYC_PER_TRANSACTION_LIMIT_EXCEEDED',
  'KYC_BALANCE_CAP_EXCEEDED',
  'RECIPIENT_BALANCE_CAP_EXCEEDED',
  'LIMIT_REACHED',
  'CARD_LIMIT_REACHED',
  'CBN_REACTIVATION_LIMIT',
  'RECENT_PIN_FAILURES',
  'DEVICE_RECENTLY_CHANGED',
]);

const ALREADY_DONE = new Set([
  'DUPLICATE_TRANSACTION',
  'IDEMPOTENCY_KEY_REUSED',
  'TRANSACTION_COMPLETED',
  'ALREADY_REVERSED',
  'ALREADY_REVERSAL',
  'ALREADY_VERIFIED',
  'REFUNDED',
  'WITHDRAWN',
  'TERMINAL_STATE',
]);

/**
 * The dangerous set. Every one of these means a debit may exist without a
 * confirmed result, so the only safe UI is "we are checking, look at your
 * history" — never a retry button.
 */
/**
 * The provider refused the request before it created a transaction, and a status
 * query confirmed it does not exist. Nothing moved.
 *
 * Separate from UNCONFIRMED above rather than folded into it: without this set,
 * `TRANSFER_NOT_SENT` falls through to the generic `retry` default, and on the
 * external-transfer screen `retry` puts the message on the PIN pad and leaves the
 * review sheet open with a working Send button. A customer would be told the transfer
 * failed while looking at the control that appears to send it again.
 */
const NOT_SENT = new Set(['TRANSFER_NOT_SENT']);

const UNCONFIRMED = new Set([
  'PAYMENT_OUTCOME_UNCONFIRMED',
  'TRANSFER_IN_FLIGHT',
  'REQUEST_IN_PROGRESS',
  'IDEMPOTENCY_UNAVAILABLE',
  'TIMEOUT',
  'NO_RESPONSE',
  'EMPTY_RESPONSE',
  'FUNDING_FAILED_REFUND_FAILED',
  'WITHDRAWAL_FAILED_REVERSAL_FAILED',
  'ISSUER_REFUSED_REVERSAL_FAILED',
  'WITHDRAWAL_CREDIT_FAILED',
  'CREDIT_FAILED',
]);

function build(
  code: string | undefined,
  action: RestrictionAction,
  extra: Partial<Restriction> = {},
): Restriction {
  return {
    code,
    action,
    retryable: action === 'retry',
    mayHaveMoved: action === 'unconfirmed',
    ...extra,
  };
}

/**
 * Classify a thrown API error into the action the UI should take.
 *
 * Unknown codes fall through to `retry`, which is the right default for a
 * transient server fault — but note the ordering: `UNCONFIRMED` is checked before
 * the generic 5xx fallback precisely so that a timeout is never downgraded into
 * "just try again".
 */
export function classifyRestriction(error: unknown): Restriction {
  const e = (error ?? {}) as Record<string, any>;
  const data = (e.data ?? {}) as Record<string, unknown>;
  const code: string | undefined =
    typeof e.code === 'string'
      ? e.code
      : typeof data.code === 'string'
        ? data.code
        : undefined;
  const status: number | undefined =
    typeof e.status === 'number' ? e.status : undefined;

  const requiredTier =
    typeof data.requiredTier === 'number' ? data.requiredTier : undefined;

  if (code) {
    if (VERIFY_IDENTITY.has(code)) {
      return build(code, 'verify-identity', { requiredTier });
    }
    if (SET_PIN.has(code)) return build(code, 'set-pin');
    if (STEP_UP.has(code)) return build(code, 'step-up');
    if (UNCONFIRMED.has(code)) return build(code, 'unconfirmed');
    if (NOT_SENT.has(code)) return build(code, 'not-sent');
    if (ALREADY_DONE.has(code)) return build(code, 'already-done');
    if (BLOCKED.has(code)) return build(code, 'blocked');
    if (WAIT.has(code)) return build(code, 'wait');
    if (code === 'ACCOUNT_IS_INTERNAL') return build(code, 'use-internal-rail');
  }

  // A gateway timeout on a money call is the unconfirmed case, not a retry case:
  // the request may well have been received and applied.
  if (status === 408 || status === 504) return build(code, 'unconfirmed');
  if (status === 429) return build(code, 'wait');
  if (status === 409) return build(code, 'already-done');
  if (status === 403 && requiredTier !== undefined) {
    return build(code, 'verify-identity', { requiredTier });
  }

  return build(code, 'retry');
}

/**
 * Whether a failed money operation may safely be retried with the SAME
 * idempotency key.
 *
 * Reusing the key is what makes a retry safe — the backend recognises the second
 * attempt as the same intent and returns the first outcome instead of moving
 * money again. A retry with a fresh key is a second transfer.
 */
export function isSafeToRetryWithSameKey(error: unknown): boolean {
  const { action } = classifyRestriction(error);
  return action === 'retry' || action === 'unconfirmed';
}
