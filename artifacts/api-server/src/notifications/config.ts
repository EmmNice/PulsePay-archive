/**
 * Push configuration, read from the environment on every access.
 *
 * Getters rather than captured constants, matching email/config.ts: tests change
 * process.env between cases and a module-load snapshot silently ignores them. The
 * VAPID constants this replaces were exactly that snapshot — `const VAPID_PUBLIC =
 * process.env.VAPID_PUBLIC_KEY ?? ""` at the top of routes.ts, which is why nothing
 * could test the unconfigured path.
 */

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  // Railway values are pasted by hand; a trailing newline on an access token
  // produces an opaque 401 that reads like a revoked credential.
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

interface PushConfigShape {
  /**
   * Expo access token.
   *
   * Optional for sending, and it should still be set. Without it, Expo accepts a
   * send from anybody who knows a push token, and push tokens are not secrets — they
   * are handed to the client and travel through our own API. With it, Expo rejects
   * sends that are not ours. Absence is reported by readiness rather than assumed
   * fine.
   */
  readonly accessToken: string | undefined;
  readonly configured: boolean;
  readonly sendUrl: string;
  readonly receiptsUrl: string;
}

export const pushConfig: PushConfigShape = {
  get accessToken(): string | undefined {
    return env("EXPO_ACCESS_TOKEN");
  },
  get configured(): boolean {
    return !!pushConfig.accessToken;
  },
  // Overridable so tests can point at a local server instead of stubbing fetch.
  get sendUrl(): string {
    return env("EXPO_PUSH_SEND_URL") ?? "https://exp.host/--/api/v2/push/send";
  },
  get receiptsUrl(): string {
    return (
      env("EXPO_PUSH_RECEIPTS_URL") ?? "https://exp.host/--/api/v2/push/getReceipts"
    );
  },
};

/**
 * Expo's documented request limits.
 *
 * Exceeding either is a 400 for the whole batch, so a single over-long array would
 * lose every notification in it rather than the surplus.
 */
export const MAX_MESSAGES_PER_SEND = 100;
export const MAX_TICKETS_PER_RECEIPT_QUERY = 1000;

/** Concurrent requests to Expo. Modest: a bank does not need to be the loudest. */
export const SEND_CONCURRENCY = 4;

/** Expo asks for at least 15 minutes before a receipt is queried. */
export const RECEIPT_MIN_AGE_MS = 15 * 60_000;

/**
 * How long an unresolved ticket is kept.
 *
 * Expo does not keep receipts indefinitely, so a ticket older than this will never
 * resolve and is written off rather than queried forever.
 */
export const RECEIPT_RETENTION_MS = 72 * 60 * 60_000;

/** Rows claimed per worker pass. Bounded so one pass cannot run for a whole cron interval. */
export const OUTBOX_BATCH_SIZE = 500;

/**
 * Only tokens of this shape are accepted.
 *
 * Expo issues `ExponentPushToken[...]`; the bare-FCM/APNs form is not something this
 * app produces. Rejecting at registration keeps unsendable rows out of the table,
 * where they would otherwise consume five delivery attempts each.
 */
const EXPO_TOKEN = /^ExponentPushToken\[[^\]\s]+\]$/;

export function isExpoPushToken(value: unknown): value is string {
  return typeof value === "string" && EXPO_TOKEN.test(value);
}
