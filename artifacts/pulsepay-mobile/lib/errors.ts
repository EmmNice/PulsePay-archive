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

const FALLBACKS: Record<ErrorContext, string> = {
  generic: 'Something went wrong on our side. Please try again in a moment.',
  transfer:
    'We could not complete this transfer. No money has left your account. Please try again.',
  bill: 'We could not complete this payment. If you were debited, the amount is returned automatically.',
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

/** Logs the real error and returns the safe string, so detail is never lost. */
export function reportError(
  error: unknown,
  context: ErrorContext = 'generic',
  where?: string,
): string {
  console.error(`[${where ?? context}]`, error);
  return toUserMessage(error, context);
}
