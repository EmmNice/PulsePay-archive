import {
  dispositionForCode,
  type PushDisposition,
} from "./pushErrors.js";

/**
 * Turning queued rows into messages, and tickets back into per-row outcomes.
 *
 * Split out of worker.ts and free of database and network imports, because this is the
 * subtle part and the worker around it is only I/O. Two things here are easy to get
 * wrong and impossible to notice in production:
 *
 *   - One outbox row fans out to every device the customer has, so tickets are
 *     per-MESSAGE while status is per-ROW. A row is finished when no device still needs
 *     retrying, not when the first one succeeds.
 *   - Tickets come back positionally aligned with the messages sent. Lose that
 *     alignment and failures are attributed to the wrong device, which means disabling
 *     tokens that were fine.
 */

export interface OutboxRowLike {
  id: number;
  userId: string;
  title: string;
  body: string;
  data: unknown;
  channelId: string;
  attempts: number;
  /** Optional big-picture banner for a rich marketing push. */
  imageUrl?: string | null;
}

export interface DeviceLike {
  token: string;
  platform: string;
}

export interface PlannedMessage {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  channelId: string;
  sound: "default";
  priority: "default" | "high";
  /** Set only when the row carries a banner image — a rich marketing push. */
  richContent?: { image?: string };
  /** iOS: lets a Notification Service Extension attach the image. See `buildSendPlan`. */
  mutableContent?: boolean;
}

export interface MessageOrigin {
  outboxId: number;
  attempts: number;
  token: string;
}

export interface SendPlan {
  messages: PlannedMessage[];
  /** Positionally aligned with `messages`. */
  origins: MessageOrigin[];
  /** Rows with no live device. Completed, not retried. */
  rowsWithoutDevice: number[];
}

/**
 * Expand rows into one message per (row, device).
 *
 * A row with no live device is reported separately rather than queued: five attempts
 * against a customer who has never installed the app are five certain failures, and the
 * in-app notification has already been written either way.
 */
export function buildSendPlan(
  rows: readonly OutboxRowLike[],
  devicesByUser: ReadonlyMap<string, readonly DeviceLike[]>,
): SendPlan {
  const messages: PlannedMessage[] = [];
  const origins: MessageOrigin[] = [];
  const rowsWithoutDevice: number[] = [];

  for (const row of rows) {
    const devices = devicesByUser.get(row.userId) ?? [];
    if (devices.length === 0) {
      rowsWithoutDevice.push(row.id);
      continue;
    }

    const image = typeof row.imageUrl === "string" && row.imageUrl.trim() ? row.imageUrl.trim() : null;
    for (const device of devices) {
      messages.push({
        to: device.token,
        title: row.title,
        body: row.body,
        data:
          row.data && typeof row.data === "object"
            ? (row.data as Record<string, unknown>)
            : {},
        channelId: row.channelId,
        sound: "default",
        /*
         * Money and security should wake the device rather than wait for a
         * maintenance window. On Android the channel decides this; `priority` is the
         * iOS half of the same intent.
         */
        priority: row.channelId === "general" ? "default" : "high",
        /*
         * A banner turns this into a big-picture notification on Android, where the OS
         * renders `richContent.image` itself.
         *
         * `mutableContent` is the iOS half. iOS will not download a remote image on its
         * own — a Notification Service Extension has to intercept the payload and attach
         * it, and the extension is only ALLOWED to run when the push is flagged mutable.
         * Setting it here means the day the extension ships in a native build, images
         * start appearing on iOS with no server change; until then iOS delivers the
         * title and body, which is the same as before. Sending it is harmless on a build
         * with no extension: the flag is simply not acted on.
         */
        ...(image ? { richContent: { image }, mutableContent: true } : {}),
      });
      origins.push({ outboxId: row.id, attempts: row.attempts, token: device.token });
    }
  }

  return { messages, origins, rowsWithoutDevice };
}

export interface TicketLike {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
}

export interface RowOutcome {
  outboxId: number;
  attempts: number;
  /** True when at least one device failed in a way worth trying again. */
  retry: boolean;
  /** Recorded even when not retrying, so the row says why nothing arrived. */
  error?: string;
}

export interface TokenAction {
  token: string;
  disposition: PushDisposition;
}

export interface OutcomePlan {
  /** Tickets to store so their receipts can be collected later. */
  ticketRows: { ticketId: string; outboxId: number; token: string }[];
  rowOutcomes: RowOutcome[];
  /** Per-token dispositions for the caller to apply. */
  tokenActions: TokenAction[];
}

/**
 * Attribute tickets back to rows and tokens.
 *
 * `tickets[i]` belongs to `origins[i]`. A ticket with no matching origin is ignored
 * rather than guessed at — misattributing a `DeviceNotRegistered` disables a working
 * device, and a token can only be reissued by the client, so the customer would go
 * silently unreachable until they reopened the app.
 *
 * A row is retried only if some device failed retryably. If its only failures were dead
 * tokens, the row is complete: resending would go to the same dead tokens.
 */
export function planOutcomes(
  tickets: readonly TicketLike[],
  origins: readonly MessageOrigin[],
): OutcomePlan {
  const ticketRows: OutcomePlan["ticketRows"] = [];
  const tokenActions: TokenAction[] = [];
  const byRow = new Map<number, RowOutcome>();

  for (let i = 0; i < tickets.length; i += 1) {
    const ticket = tickets[i];
    const origin = origins[i];
    if (!ticket || !origin) continue;

    const outcome =
      byRow.get(origin.outboxId) ??
      ({ outboxId: origin.outboxId, attempts: origin.attempts, retry: false } as RowOutcome);

    if (ticket.status === "ok" && ticket.id) {
      ticketRows.push({
        ticketId: ticket.id,
        outboxId: origin.outboxId,
        token: origin.token,
      });
    } else {
      const disposition = dispositionForCode(ticket.details?.error, ticket.message);
      tokenActions.push({ token: origin.token, disposition });

      if (
        disposition.action === "retry" ||
        disposition.action === "retry_config_fault"
      ) {
        outcome.retry = true;
        outcome.error = disposition.reason;
      } else if (!outcome.error) {
        outcome.error = disposition.reason;
      }
    }

    byRow.set(origin.outboxId, outcome);
  }

  return { ticketRows, rowOutcomes: [...byRow.values()], tokenActions };
}
