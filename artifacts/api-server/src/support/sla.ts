import { isSettled, type TicketStatus } from "./status";

export type TicketPriority = "low" | "normal" | "high" | "urgent";

export const TICKET_PRIORITIES: readonly TicketPriority[] = ["low", "normal", "high", "urgent"];

export function isTicketPriority(value: unknown): value is TicketPriority {
  return typeof value === "string" && (TICKET_PRIORITIES as readonly string[]).includes(value);
}

export interface SlaTarget {
  firstResponseHours: number;
  resolutionHours: number;
  label: string;
}

export const SLA_TARGETS: Readonly<Record<TicketPriority, SlaTarget>> = {
  urgent: { firstResponseHours: 1,  resolutionHours: 24,  label: "within 1 hour" },
  high:   { firstResponseHours: 4,  resolutionHours: 48,  label: "within 4 hours" },
  normal: { firstResponseHours: 24, resolutionHours: 120, label: "within 24 hours" },
  low:    { firstResponseHours: 48, resolutionHours: 240, label: "within 48 hours" },
} as const;

export function slaFor(priority: string | null | undefined): SlaTarget {
  return isTicketPriority(priority) ? SLA_TARGETS[priority] : SLA_TARGETS.normal;
}

const HOUR_MS = 60 * 60 * 1000;

export interface ComputedDeadlines {
  firstResponseDueAt: Date;
  resolutionDueAt: Date;
}

export function deadlinesFor(priority: string | null | undefined, from: Date = new Date()): ComputedDeadlines {
  const target = slaFor(priority);
  return {
    firstResponseDueAt: new Date(from.getTime() + target.firstResponseHours * HOUR_MS),
    resolutionDueAt: new Date(from.getTime() + target.resolutionHours * HOUR_MS),
  };
}

export interface SlaState {
  responded: boolean;
  firstResponseBreached: boolean;
  resolutionBreached: boolean;
  minutesToFirstResponse: number | null;
  nextDueAt: Date | null;
  state: "ON_TIME" | "DUE_SOON" | "BREACHED" | "MET";
}

export const DUE_SOON_MINUTES = 30;

export function evaluateSla(ticket: {
  status: TicketStatus | string;
  createdAt: Date | string;
  firstResponseDueAt?: Date | string | null;
  resolutionDueAt?: Date | string | null;
  firstRespondedAt?: Date | string | null;
  resolvedAt?: Date | string | null;
  priority?: string | null;
}, now: Date = new Date()): SlaState {
  const d = (v: Date | string | null | undefined): Date | null => (v ? new Date(v) : null);

  const firstDue = d(ticket.firstResponseDueAt) ?? deadlinesFor(ticket.priority, new Date(ticket.createdAt)).firstResponseDueAt;
  const resDue = d(ticket.resolutionDueAt) ?? deadlinesFor(ticket.priority, new Date(ticket.createdAt)).resolutionDueAt;
  const responded = !!d(ticket.firstRespondedAt);
  const settled = isSettled(ticket.status as TicketStatus);

  const firstResponseBreached = !responded && now > firstDue;
  const resolutionBreached = !settled && now > resDue;

  const minutesToFirstResponse = responded
    ? null
    : Math.round((firstDue.getTime() - now.getTime()) / 60000);

  const nextDueAt = settled ? null : responded ? resDue : firstDue;

  let state: SlaState["state"];
  if (settled) {
    state = "MET";
  } else if (firstResponseBreached || resolutionBreached) {
    state = "BREACHED";
  } else if (nextDueAt && nextDueAt.getTime() - now.getTime() <= DUE_SOON_MINUTES * 60000) {
    state = "DUE_SOON";
  } else {
    state = "ON_TIME";
  }

  return {
    responded,
    firstResponseBreached,
    resolutionBreached,
    minutesToFirstResponse,
    nextDueAt,
    state,
  };
}

export function customerCaseAgeMessage(ticket: Parameters<typeof evaluateSla>[0], now: Date = new Date()): string {
  const sla = evaluateSla(ticket, now);

  if (ticket.status === "RESOLVED") return "This case has been resolved.";
  if (ticket.status === "CLOSED") return "This case is closed.";
  if (ticket.status === "REJECTED")
    return "We reviewed your report and could not approve the requested resolution.";
  if (ticket.status === "ACTION_REQUIRED") return "We're waiting for your reply to our email before we can continue.";
  if (ticket.status === "AWAITING_PROVIDER")
    return "We're checking this transaction. You'll see every update here.";

  if (sla.resolutionBreached || sla.firstResponseBreached) {
    return "This one is taking longer than usual. It has been prioritised, and you'll see every update here.";
  }
  return "We're looking into this. You'll see every update here as soon as we have it.";
}
