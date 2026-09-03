import pLimit from "p-limit";
import pRetry, { AbortError } from "p-retry";
import {
  MAX_MESSAGES_PER_SEND,
  MAX_TICKETS_PER_RECEIPT_QUERY,
  SEND_CONCURRENCY,
  pushConfig,
} from "./config.js";
import { shouldRetryHttpStatus } from "./pushErrors.js";

/**
 * The Expo push HTTP API, spoken directly.
 *
 * ## Why not expo-server-sdk
 *
 * The SDK's value is chunking, retry and concurrency limiting. `p-limit` and
 * `p-retry` are already dependencies of this package and Node 22 has native `fetch`,
 * so taking the SDK would add `undici@^7`, `promise-limit` and `promise-retry` to
 * provide primitives we hold already. Owning ~150 lines also makes the retry
 * behaviour and the chunk boundaries directly testable, which matters more here than
 * elsewhere because the failure mode is silence: a dropped notification produces no
 * error anybody sees.
 *
 * Two limits are load-bearing. Exceeding either is a 400 for the WHOLE request, so an
 * over-long array loses every message in it rather than the surplus.
 */

export interface ExpoMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  channelId?: string;
  sound?: "default" | null;
  priority?: "default" | "normal" | "high";
  badge?: number;
  /**
   * A big-picture banner, for marketing broadcasts. Expo renders `richContent.image`
   * as a large image notification on Android automatically. (iOS needs a native
   * Notification Service Extension to show it, which a future native build adds; the
   * text still delivers there in the meantime.)
   */
  richContent?: { image?: string };
  /**
   * iOS only, and a precondition for the image ever appearing there: a Notification
   * Service Extension may only modify a push that is flagged mutable. Set alongside
   * `richContent` so images light up on iOS the moment the extension ships, with no
   * server change. Ignored by builds without one.
   */
  mutableContent?: boolean;
}

/** One ticket, as returned by the send endpoint. */
export type ExpoTicket =
  | { status: "ok"; id: string }
  | { status: "error"; message: string; details?: { error?: string } };

/** One receipt, as returned by the receipts endpoint. */
export type ExpoReceipt =
  | { status: "ok" }
  | { status: "error"; message: string; details?: { error?: string } };

export class ExpoPushHttpError extends Error {
  status: number;
  retryable: boolean;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ExpoPushHttpError";
    this.status = status;
    this.retryable = shouldRetryHttpStatus(status);
  }
}

function headers(): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    // Expo returns a smaller body when this is set; harmless when it is not honoured.
    "Accept-Encoding": "gzip, deflate",
  };
  const token = pushConfig.accessToken;
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/**
 * POST JSON to Expo with retry.
 *
 * `AbortError` is how p-retry is told to stop: a 400 means the request itself is
 * malformed, and repeating it five times only delays finding out.
 */
async function postJson<T>(url: string, payload: unknown): Promise<T> {
  return pRetry(
    async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const error = new ExpoPushHttpError(
          response.status,
          `Expo push API ${response.status}: ${text.slice(0, 500)}`,
        );
        if (!error.retryable) throw new AbortError(error);
        throw error;
      }

      const parsed = (await response.json().catch(() => null)) as
        | { data?: T; errors?: unknown }
        | null;

      if (!parsed || parsed.data === undefined) {
        /*
         * A 200 whose body is not the documented shape. Treated as retryable: in
         * practice this is a proxy or gateway page rather than Expo, which is
         * transient. Retrying a genuinely malformed contract costs five attempts;
         * abandoning a transient proxy error loses a notification about money.
         */
        throw new ExpoPushHttpError(502, "Expo push API returned an unexpected body");
      }

      return parsed.data;
    },
    {
      retries: 3,
      minTimeout: 500,
      maxTimeout: 4_000,
      // A network failure throws before any response, and is retryable by default.
    },
  );
}

/** Split into chunks no larger than `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size < 1) throw new Error("chunk size must be at least 1");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Send messages, returning one ticket per message in the order given.
 *
 * The returned array is positionally aligned with the input, which is what lets the
 * caller attribute a ticket to the token it was for. A chunk that fails outright
 * yields synthetic error tickets for its slice rather than shortening the array —
 * a shorter array would silently misalign every ticket after the gap and attribute
 * failures to the wrong devices.
 */
export async function sendPushNotifications(
  messages: readonly ExpoMessage[],
): Promise<ExpoTicket[]> {
  if (messages.length === 0) return [];

  const chunks = chunk(messages, MAX_MESSAGES_PER_SEND);
  const limit = pLimit(SEND_CONCURRENCY);

  const results = await Promise.all(
    chunks.map((batch) =>
      limit(async (): Promise<ExpoTicket[]> => {
        try {
          const tickets = await postJson<ExpoTicket[]>(pushConfig.sendUrl, batch);
          // Expo should return one ticket per message. If it does not, pad rather
          // than misalign.
          if (!Array.isArray(tickets) || tickets.length !== batch.length) {
            return batch.map(
              (): ExpoTicket => ({
                status: "error",
                message: "Expo returned a ticket count that did not match the batch",
              }),
            );
          }
          return tickets;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return batch.map((): ExpoTicket => ({ status: "error", message }));
        }
      }),
    ),
  );

  return results.flat();
}

/**
 * Fetch receipts for ticket ids.
 *
 * Keyed by ticket id rather than positional, because Expo omits ids it has no receipt
 * for yet — an absent entry means "not resolved", which is different from an error and
 * must not be read as one.
 */
export async function getPushReceipts(
  ticketIds: readonly string[],
): Promise<Record<string, ExpoReceipt>> {
  if (ticketIds.length === 0) return {};

  const chunks = chunk(ticketIds, MAX_TICKETS_PER_RECEIPT_QUERY);
  const limit = pLimit(SEND_CONCURRENCY);

  const results = await Promise.all(
    chunks.map((ids) =>
      limit(async (): Promise<Record<string, ExpoReceipt>> => {
        try {
          return await postJson<Record<string, ExpoReceipt>>(
            pushConfig.receiptsUrl,
            { ids },
          );
        } catch (err) {
          /*
           * Returning nothing rather than synthetic errors. An unresolved ticket is
           * retried on the next sweep; inventing an error would disable tokens on the
           * strength of a network failure.
           */
          console.warn(
            `[Push] receipt query failed for ${ids.length} ticket(s): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return {};
        }
      }),
    ),
  );

  return Object.assign({}, ...results) as Record<string, ExpoReceipt>;
}
