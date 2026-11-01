export type RestrictionAction =
  | 'verify-identity'
  | 'set-pin'
  | 'step-up'
  | 'blocked'
  | 'wait'
  | 'already-done'
  | 'unconfirmed'
  | 'use-internal-rail'
  | 'not-sent'
  | 'retry';

export interface Restriction {
  code?: string;
  action: RestrictionAction;
  requiredTier?: number;
  retryable: boolean;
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
  'RECOVERY_RESTRICTED',
  'WITHDRAWAL_UNDER_REVIEW',
  'EMERGENCY_LOCK_ACTIVE',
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

  if (status === 408 || status === 504) return build(code, 'unconfirmed');
  if (status === 429) return build(code, 'wait');
  if (status === 409) return build(code, 'already-done');
  if (status === 403 && requiredTier !== undefined) {
    return build(code, 'verify-identity', { requiredTier });
  }

  return build(code, 'retry');
}

export function isSafeToRetryWithSameKey(error: unknown): boolean {
  const { action } = classifyRestriction(error);
  return action === 'retry' || action === 'unconfirmed';
}
