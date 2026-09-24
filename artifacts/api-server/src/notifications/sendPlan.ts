import {
  dispositionForCode,
  type PushDisposition,
} from "./pushErrors.js";

export interface OutboxRowLike {
  id: number;
  userId: string;
  title: string;
  body: string;
  data: unknown;
  channelId: string;
  attempts: number;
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
  richContent?: { image?: string };
  mutableContent?: boolean;
}

export interface MessageOrigin {
  outboxId: number;
  attempts: number;
  token: string;
}

export interface SendPlan {
  messages: PlannedMessage[];
  origins: MessageOrigin[];
  rowsWithoutDevice: number[];
}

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
        priority: row.channelId === "general" ? "default" : "high",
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
  retry: boolean;
  error?: string;
}

export interface TokenAction {
  token: string;
  disposition: PushDisposition;
}

export interface OutcomePlan {
  ticketRows: { ticketId: string; outboxId: number; token: string }[];
  rowOutcomes: RowOutcome[];
  tokenActions: TokenAction[];
}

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
