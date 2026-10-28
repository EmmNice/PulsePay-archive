import pLimit from "p-limit";
import pRetry, { AbortError } from "p-retry";
import {
  MAX_MESSAGES_PER_SEND,
  MAX_TICKETS_PER_RECEIPT_QUERY,
  SEND_CONCURRENCY,
  pushConfig,
} from "./config.js";
import { shouldRetryHttpStatus } from "./pushErrors.js";

const EXPO_PUSH_TIMEOUT_MS = 10_000;

export interface ExpoMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  channelId?: string;
  sound?: "default" | null;
  priority?: "default" | "normal" | "high";
  badge?: number;
  richContent?: { image?: string };
  mutableContent?: boolean;
}

export type ExpoTicket =
  | { status: "ok"; id: string }
  | { status: "error"; message: string; details?: { error?: string } };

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
    "Accept-Encoding": "gzip, deflate",
  };
  const token = pushConfig.accessToken;
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function postJson<T>(url: string, payload: unknown): Promise<T> {
  return pRetry(
    async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(payload),
        // Per attempt, so pRetry can retry a stalled request instead of waiting on it forever.
        signal: AbortSignal.timeout(EXPO_PUSH_TIMEOUT_MS),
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
        throw new ExpoPushHttpError(502, "Expo push API returned an unexpected body");
      }

      return parsed.data;
    },
    {
      retries: 3,
      minTimeout: 500,
      maxTimeout: 4_000,
    },
  );
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size < 1) throw new Error("chunk size must be at least 1");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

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
