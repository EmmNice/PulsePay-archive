/**
 * Turning thrown errors into something a customer should actually read.
 *
 * The app had 77 places passing `e.message` straight into a toast. Most backend
 * messages are already written for customers ("Insufficient balance",
 * "Incorrect PIN"), so blanket-replacing them would make the product worse. The
 * problem is the minority that leak internals, which is how a customer ended up
 * being shown:
 *
 *   "verifyBvn failed: Transaction reference must be between 8 and 15 characters"
 *
 * That is a provider contract detail. It tells the customer nothing they can act
 * on, and it exposes how the integration works.
 *
 * So this module classifies rather than rewrites: a message that looks like it
 * was written for a human passes through untouched; one that looks like it
 * escaped from a log is replaced with plain language for that situation. The
 * technical text is never discarded — callers log it.
 *
 * It deliberately does NOT soften failures. A failure still reads as a failure.
 */

/** Signals that a string was written for a developer, not a customer. */
const INTERNAL_MARKERS: RegExp[] = [
  /\b\w+ (failed|error):/i,          // "verifyBvn failed:", "psbAuth error:"
  /\b(undefined|null|NaN)\b/,        // leaked variables
  /\b[45]\d{2}\b\s*(status|response)/i,
  /\bECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN\b/,
  /\b(stack|traceback)\b/i,
  /\bat\s+\w+\s*\(/,                 // stack frame
  /\b(SQL|syntax error|constraint|relation ".*" does not exist)/i,
  /\b(axios|fetch|TypeError|ReferenceError|SyntaxError)\b/,
  /request (id|reference) must be/i, // provider field-contract errors
  /\bmust be between \d+ and \d+ characters\b/i,
  /^\s*\{[\s\S]*\}\s*$/,             // a raw JSON blob
  /<\/?[a-z][\s\S]*>/i,              // an HTML error page
  /*
   * An HTTP reason phrase reaching the customer as the whole message.
   *
   * `throwIfResNotOk` falls back to `res.statusText` when a failed response has an empty body,
   * which is what a proxy in front of the API sends. "Bad Gateway" is not copy — it is the name of
   * a status code, and it tells a customer nothing about their money. The mobile client had the
   * same class of leak with its own `Request failed (502)` string; both now fall through to the
   * context fallback, so a screenshot from either client describes the failure the same way.
   */
  /^(bad gateway|service unavailable|gateway timeout|internal server error)$/i,
];

/** Context-appropriate fallbacks, so the copy is not uselessly generic. */
export type ErrorContext =
  | "generic"
  | "transfer"
  | "bill"
  | "card"
  | "kyc"
  | "auth"
  | "load"
  | "support";

const FALLBACKS: Record<ErrorContext, string> = {
  generic: "Something went wrong on our side. Please try again in a moment.",
  transfer:
    "We could not complete this transfer. No money has left your account. Please try again.",
  bill: "We could not complete this payment. If you were debited, the amount is returned automatically.",
  card: "We could not complete that card action. Please try again in a moment.",
  kyc: "We could not verify your details right now. Please check the information and try again.",
  auth: "We could not sign you in. Please check your details and try again.",
  load: "We could not load this. Check your connection and try again.",
  // Support failures must never imply the case itself was lost: a customer who
  // thinks their complaint vanished files it again, and the queue fills with
  // duplicates of the same issue.
  support: "We could not complete that just now. Your case is safe — please try again in a moment.",
};

/** Error codes the API returns that deserve specific wording. */
const CODE_MESSAGES: Record<string, string> = {
  PIN_REQUIRED: "Enter your Payment PIN to authorise this transaction.",
  PIN_INVALID: "That Payment PIN is incorrect.",
  PIN_LOCKED:
    "Your Payment PIN is locked after too many incorrect attempts. Contact support to unlock it.",
  INSUFFICIENT_FUNDS: "You do not have enough balance for this transaction.",
  OTP_EXPIRED: "That code has expired. Request a new one.",
  CARD_DETAILS_UNAVAILABLE:
    "Card details cannot be shown right now. Please try again shortly.",
  KYC_REQUIRED: "Verify your identity to use this feature.",
  DUPLICATE_TRANSACTION:
    "This looks like a repeat of a transaction you just made. Check your history before trying again.",
  RATE_LIMITED: "Too many attempts. Please wait a moment and try again.",
  /*
   * "Account locked" was the copy here for a restriction that has never affected
   * sign-in. It only ever pauses money-out, and it lifts by itself after 24 hours —
   * telling customers to contact support sent them to a queue for something that would
   * resolve on its own.
   */
  ACCOUNT_LOCKED:
    "Money-out transactions are paused after too many incorrect PIN attempts. You can still sign in and view your balance.",
  STEP_UP_REQUIRED: "Confirm your PIN to continue — you have been away for a few minutes.",
  /*
   * Request signing rejected the money-moving request. "Try again" is the wrong
   * instruction — the retry resends the same missing/mismatched signature. A fresh
   * sign-in re-issues this device's signing secret, which is what actually fixes it.
   */
  SIGNATURE_REQUIRED:
    "We could not verify this device. Please sign out and sign in again to re-secure it, then try once more.",
  SIGNATURE_INVALID:
    "We could not verify this device. Please sign out and sign in again to re-secure it, then try once more.",
};

/**
 * Codes whose server message is deliberately allowed through verbatim.
 *
 * These carry figures only the server knows — hours remaining, which credential change
 * caused a hold, how much of an hourly allowance is left. Adding any of them to
 * CODE_MESSAGES above would replace that detail with static copy, because a code match
 * short-circuits before the message is ever examined. Listing them here does nothing at
 * runtime; it exists so the next person to add a code can see the distinction, and so
 * the test that checks these messages survive classification has something to name.
 */
export const DYNAMIC_MESSAGE_CODES = [
  "TRANSFERS_RESTRICTED",
  "TRANSFER_HOLD_ACTIVE",
  /* Carries the naira still owed on a reversed card withdrawal. */
  "RECOVERY_RESTRICTED",
  /* Carries which currency the card is actually held in. */
  "CURRENCY_MISMATCH",
  /* Both explain a specific withdrawal's state; static copy would lose the detail. */
  "WITHDRAWAL_ALREADY_PENDING",
  "WITHDRAWAL_UNDER_REVIEW",
  "PROCEEDS_TOO_SMALL",
  "CARD_FROZEN",
  "VELOCITY_HOURLY_COUNT_EXCEEDED",
  "VELOCITY_HOURLY_AMOUNT_EXCEEDED",
  "VELOCITY_DAILY_COUNT_EXCEEDED",
  "INVALID_CREDENTIALS",
] as const;

function looksInternal(message: string): boolean {
  return INTERNAL_MARKERS.some((re) => re.test(message));
}

/** Pull a usable message and code out of whatever was thrown. */
function unwrap(error: unknown): { message: string; code?: string } {
  if (!error) return { message: "" };
  if (typeof error === "string") return { message: error };

  const e = error as Record<string, any>;
  const code =
    typeof e.code === "string"
      ? e.code
      : typeof e.body?.code === "string"
        ? e.body.code
        : undefined;

  // Many callers throw `new Error(\`${status}: ${body}\`)`, so strip a leading
  // HTTP status before deciding whether the remainder is customer-safe.
  let message =
    (typeof e.message === "string" && e.message) ||
    (typeof e.body?.message === "string" && e.body.message) ||
    "";
  message = message.replace(/^\s*[45]\d{2}\s*[:-]\s*/, "").trim();

  // If what remains is a JSON body, try to lift `message` out of it.
  if (message.startsWith("{")) {
    try {
      const parsed = JSON.parse(message);
      if (typeof parsed?.message === "string") message = parsed.message;
    } catch {
      /* leave as-is; looksInternal will catch it */
    }
  }

  return { message, code };
}

/**
 * The customer-facing string for a thrown error.
 *
 * Always log the original alongside this — the technical detail is still needed
 * for support and debugging, it just does not belong in the UI.
 */
export function toUserMessage(
  error: unknown,
  context: ErrorContext = "generic",
): string {
  const { message, code } = unwrap(error);

  if (code && CODE_MESSAGES[code]) return CODE_MESSAGES[code];

  if (!message) return FALLBACKS[context];

  // Long messages are almost always logs rather than copy.
  if (message.length > 180) return FALLBACKS[context];

  if (looksInternal(message)) return FALLBACKS[context];

  return message;
}

/**
 * Convenience for toast call sites: logs the real error and returns the safe
 * string, so the technical detail is never silently lost.
 */
export function reportError(
  error: unknown,
  context: ErrorContext = "generic",
  where?: string,
): string {
  if (import.meta.env.DEV || true) {
    // Kept in production too: without this, support has nothing to work from.
    console.error(`[${where ?? context}]`, error);
  }
  return toUserMessage(error, context);
}
