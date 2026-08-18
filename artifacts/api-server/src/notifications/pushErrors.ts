/**
 * What to do about a failed Expo push, as a pure function.
 *
 * Imports nothing, so every branch can be tested exhaustively. The decision matters
 * more than it looks: one of these branches deletes rows, and getting the condition
 * wrong empties the device table.
 *
 * ## Expo reports failure in two places, at two different times
 *
 * Sending is asynchronous in two stages:
 *
 *   1. `POST /--/api/v2/push/send` returns a TICKET per message, immediately.
 *   2. `POST /--/api/v2/push/getReceipts` returns a RECEIPT per ticket, later.
 *
 * `DeviceNotRegistered` — the common, expected failure, meaning the app was
 * uninstalled or the token rotated — usually arrives in the RECEIPT. A ticket can
 * report `ok` and the receipt fifteen minutes later report the device is gone. So
 * cleanup driven only by tickets misses most dead tokens and the table fills with
 * addresses that can never be reached. Both stages route through here for that
 * reason.
 */

/** Expo's documented `details.error` values. */
export type ExpoErrorCode =
  | "DeviceNotRegistered"
  | "MessageTooBig"
  | "MessageRateExceeded"
  | "MismatchSenderId"
  | "InvalidCredentials";

export type PushDisposition =
  /** The token is dead. Disable it; do not retry the message. */
  | { action: "disable_token"; reason: string }
  /** Transient. Retry the message on the backoff schedule. */
  | { action: "retry"; reason: string }
  /**
   * Permanently undeliverable, but the token is fine. Stop trying, keep the device.
   */
  | { action: "abandon"; reason: string }
  /**
   * Our configuration is wrong, not the customer's device. Retry so the message
   * survives a fix, and above all LEAVE THE TOKEN ALONE.
   */
  | { action: "retry_config_fault"; reason: string };

/**
 * Map an Expo error code to an action.
 *
 * ## The two codes that must never disable a token
 *
 * `MismatchSenderId` and `InvalidCredentials` are reported per message, exactly like
 * `DeviceNotRegistered`, and mean the opposite thing: the FCM sender id or the push
 * credentials on OUR side are wrong. Every message in the batch fails with them.
 *
 * Treating them as a dead device would delete every token in the database on the
 * first send after a bad deploy — and that is unrecoverable without every customer
 * reopening the app, because a token can only be reissued by the client. So they get
 * their own action, and the caller is expected to leave the device row untouched.
 */
export function dispositionForCode(
  code: string | undefined,
  message?: string,
): PushDisposition {
  switch (code) {
    case "DeviceNotRegistered":
      return {
        action: "disable_token",
        reason: "DeviceNotRegistered",
      };

    case "MismatchSenderId":
      return {
        action: "retry_config_fault",
        reason:
          "MismatchSenderId — the FCM sender id configured for this project does not match the app. Fix the credentials; do not clear device tokens.",
      };

    case "InvalidCredentials":
      return {
        action: "retry_config_fault",
        reason:
          "InvalidCredentials — the push credentials for this project are wrong or expired. Fix the credentials; do not clear device tokens.",
      };

    case "MessageRateExceeded":
      return { action: "retry", reason: "MessageRateExceeded" };

    case "MessageTooBig":
      /*
       * Not retryable: the same payload will be the same size next time. Payloads are
       * truncated before sending, so reaching this means the limit moved or the
       * truncation is wrong — worth an abandon that names itself rather than a loop.
       */
      return { action: "abandon", reason: "MessageTooBig" };

    default:
      /*
       * An unrecognised code. Retried rather than abandoned because Expo adds codes,
       * and the failure direction matters: retrying something permanent wastes five
       * attempts, abandoning something transient loses a notification about money.
       */
      return {
        action: "retry",
        reason: code ? `Unrecognised Expo error: ${code}` : (message ?? "Unknown push failure"),
      };
  }
}

/** True when this disposition means the device row should be disabled. */
export function shouldDisableToken(disposition: PushDisposition): boolean {
  return disposition.action === "disable_token";
}

/** True when the message should be tried again later. */
export function shouldRetry(disposition: PushDisposition): boolean {
  return (
    disposition.action === "retry" || disposition.action === "retry_config_fault"
  );
}

/**
 * Whether an HTTP failure from the Expo API is worth retrying.
 *
 * 429 and 5xx are transient. Other 4xx mean the request itself is wrong — a
 * malformed body or a bad access token — and repeating it cannot help.
 */
export function shouldRetryHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * The backoff schedule, in milliseconds, indexed by attempts already made.
 *
 * 1m, 5m, 25m, 2h, 10h — then abandoned. Roughly geometric, reaching half a day so a
 * provider outage measured in hours is ridden out rather than written off, without
 * holding a row forever.
 */
export const BACKOFF_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  25 * 60_000,
  2 * 60 * 60_000,
  10 * 60 * 60_000,
];

export const MAX_ATTEMPTS = BACKOFF_MS.length;

/**
 * When to try again, or null when the attempt budget is spent.
 *
 * `attempts` is the count INCLUDING the one that just failed.
 */
export function nextAttemptDelayMs(attempts: number): number | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  return BACKOFF_MS[attempts] ?? null;
}

/**
 * Expo's payload ceiling is 4 KiB for the whole message. Titles and bodies here are
 * bounded by the admin schema (120 / 500) and by fixed server-side wording, so this
 * is a backstop rather than the primary control — it keeps a long merchant name in a
 * card-spend notification from turning into an undeliverable message.
 */
export const MAX_TITLE_CHARS = 120;
export const MAX_BODY_CHARS = 500;

export function truncateForPush(value: string, max: number): string {
  if (value.length <= max) return value;
  // Leave room for the ellipsis so the result is genuinely within the limit.
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}
