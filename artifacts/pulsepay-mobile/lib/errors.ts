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

export const INDETERMINATE_DEBIT_MESSAGE =
  'Your payment is being completed and we are confirming it now. This usually takes a few ' +
  'moments — your transaction history will show the final status, so there is no need to try again.';

export function isTransportFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (typeof (err as { status?: unknown }).status === 'number') return false;
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    /network request failed|timed? ?out|aborted|connection/i.test(err.message)
  );
}

export function isUnansweredByApi(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; data?: Record<string, unknown> };
  if (e.status !== 502 && e.status !== 503 && e.status !== 504) return false;
  const body = e.data ?? {};
  return (
    typeof body.message !== 'string' &&
    typeof body.error !== 'string' &&
    typeof body.code !== 'string'
  );
}

export function isIndeterminateOutcome(err: unknown): boolean {
  return isTransportFailure(err) || isUnansweredByApi(err);
}

const FALLBACKS: Record<ErrorContext, string> = {
  generic: 'Something went wrong on our side. Please try again in a moment.',
  transfer:
    'We could not complete this transfer. No money has left your account. Please try again.',
  bill: 'We could not complete this payment, and anything debited has been returned to your wallet.',
  card: 'We could not complete that card action. Please try again in a moment.',
  kyc: 'We could not verify your details right now. Please check the information and try again.',
  auth: 'We could not sign you in. Please check your details and try again.',
  load: 'We could not load this. Check your connection and try again.',
  support:
    'We could not complete that just now. Your case is safe — please try again in a moment.',
};

const CODE_MESSAGES: Record<string, string> = {
  IDENTITY_VERIFICATION_REQUIRED:
    "The quick face check wasn't finished, so nothing was changed. Try again when you're ready.",
  IDENTITY_VERIFICATION_UNAVAILABLE: "We couldn't confirm it's you right now. Please try again shortly.",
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
  SIGNATURE_REQUIRED:
    'We could not verify this device. Please sign out and sign in again to re-secure it, then try once more.',
  SIGNATURE_INVALID:
    'We could not verify this device. Please sign out and sign in again to re-secure it, then try once more.',
};

export const DYNAMIC_MESSAGE_CODES = [
  'TRANSFERS_RESTRICTED',
  'TRANSFER_HOLD_ACTIVE',
  'RECOVERY_RESTRICTED',
  'CURRENCY_MISMATCH',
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

export function pinErrorText(outcome: { message: string; attemptsLeft: number | null }): string {
  if (outcome.attemptsLeft === null) return outcome.message;
  if (outcome.attemptsLeft <= 0) return outcome.message;
  const tries = outcome.attemptsLeft === 1 ? 'try' : 'tries';
  return `${outcome.message} ${outcome.attemptsLeft} ${tries} left.`;
}

export function reportError(
  error: unknown,
  context: ErrorContext = 'generic',
  where?: string,
): string {
  console.error(`[${where ?? context}]`, error);
  return toUserMessage(error, context);
}
