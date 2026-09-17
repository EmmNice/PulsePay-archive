/**
 * Support SLA targets.
 *
 * ## Why this exists
 *
 * There was no service-level concept anywhere in the platform. No first-response
 * target, no resolution target, no breach flag, no report. The only commitments
 * were prose buried in email copy — a dispute email promised "24–72 hours" and a
 * transfer email promised "5–10 minutes" — with nothing measuring either.
 *
 * That has two consequences. The customer cannot see when to expect a reply, so
 * they chase, which generates more tickets. And the operator cannot answer "how
 * many cases are overdue right now", which is the first question any bank's
 * support function is judged on and the first thing a regulator asks about
 * complaint handling.
 *
 * ## Design
 *
 * Targets are elapsed-time deadlines computed at creation and stored on the row,
 * not derived at read time. Two reasons: a stored deadline is queryable (the
 * overdue queue is a WHERE clause, not a full scan plus per-row arithmetic), and
 * it stays honest if the policy later changes — a case opened under a 4-hour
 * promise is not retroactively judged against a 2-hour one.
 *
 * ## Deliberately elapsed hours, not business hours
 *
 * A business-hours calendar needs holidays, timezones and an operating-hours
 * policy that nobody has set. Worse, it lets a Friday-evening fraud report show
 * as "on time" until Monday. For a payments platform where money is already gone,
 * elapsed time is the honest measure. If the business later wants working-hours
 * SLAs for low-priority queries, this is the one module that changes.
 */

import { isSettled, type TicketStatus } from "./status";

export type TicketPriority = "low" | "normal" | "high" | "urgent";

export const TICKET_PRIORITIES: readonly TicketPriority[] = ["low", "normal", "high", "urgent"];

export function isTicketPriority(value: unknown): value is TicketPriority {
  return typeof value === "string" && (TICKET_PRIORITIES as readonly string[]).includes(value);
}

export interface SlaTarget {
  /** Hours from creation within which a human must reply. */
  firstResponseHours: number;
  /** Hours from creation within which the case should be resolved. */
  resolutionHours: number;
  /** Shown to the customer, so the promise and the measurement are the same number. */
  label: string;
}

/**
 * Targets by priority.
 *
 * `urgent` is one hour because the cases that reach it are unauthorised card use,
 * account takeover and money that has left the wallet — situations where the
 * damage grows while the case waits.
 */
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
  /** Has a human replied yet? */
  responded: boolean;
  /** First response is late and has not happened. */
  firstResponseBreached: boolean;
  /** Resolution is late and the case is still open. */
  resolutionBreached: boolean;
  /** Minutes until the first-response deadline; negative once past it. */
  minutesToFirstResponse: number | null;
  /** Whichever deadline an operator should act on next. */
  nextDueAt: Date | null;
  /** ON_TIME | DUE_SOON | BREACHED | MET — a single field the queue can sort on. */
  state: "ON_TIME" | "DUE_SOON" | "BREACHED" | "MET";
}

/** Within this many minutes of a deadline, a case is flagged DUE_SOON. */
export const DUE_SOON_MINUTES = 30;

/**
 * Evaluate a ticket's SLA position.
 *
 * Pure, so the queue, the customer view and the breach report all agree — three
 * separate calculations would drift and an operator would stop trusting any of
 * them.
 *
 * An AI reply does NOT satisfy first response. The customer asked for help from
 * PulsePay; an automated answer is useful but it is not the platform taking
 * responsibility, and counting it would let the SLA read green while nobody had
 * looked. Only `agent` messages set `firstRespondedAt`.
 */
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
  // A disposition — resolved, declined or closed — stops the service clock.
  const settled = isSettled(ticket.status as TicketStatus);

  const firstResponseBreached = !responded && now > firstDue;
  const resolutionBreached = !settled && now > resDue;

  const minutesToFirstResponse = responded
    ? null
    : Math.round((firstDue.getTime() - now.getTime()) / 60000);

  // Once a human has replied the first-response clock is done; the resolution
  // deadline is what remains to act on.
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

/**
 * What the customer is told, in plain words.
 *
 * Never states a target that has already passed as though it still applies —
 * "we'll reply within 4 hours" on a case that is nine hours old is the sort of
 * thing that turns one complaint into two.
 */
/*
 * ## Why this no longer promises a time
 *
 * PulsePay is powered by a bank. A duplicate bill charge, a failed disbursement, a stuck
 * NUBAN credit — the resolution of those sits with 9PSB, not with us. We cannot commit to
 * four hours on somebody else's queue, and a promise we do not control is a second complaint
 * waiting to happen: the customer who was told "within 4 hours" and hears nothing for a day
 * has been given a grievance we manufactured ourselves on top of the one they came with.
 *
 * The honest position is that we are working on it and they will see every update here. That
 * is true regardless of whose queue the case is sitting in, and it is the only promise we can
 * actually keep.
 */
export function customerCaseAgeMessage(ticket: Parameters<typeof evaluateSla>[0], now: Date = new Date()): string {
  const sla = evaluateSla(ticket, now);

  if (ticket.status === "RESOLVED") return "This case has been resolved.";
  if (ticket.status === "CLOSED") return "This case is closed.";
  if (ticket.status === "REJECTED")
    return "We reviewed your report and could not approve the requested resolution.";
  if (ticket.status === "ACTION_REQUIRED") return "We're waiting for your reply before we can continue.";
  // No "payment partner". See `customerFacing`'s AWAITING_PROVIDER note in `status.ts`.
  if (ticket.status === "AWAITING_PROVIDER")
    return "We're checking this transaction. You'll see every update here.";

  /*
   * The internal SLA still exists and is still measured — `evaluateSla` and the breach
   * watcher are untouched, because knowing when a case is running late is how support leads
   * do their job. What changed is that the customer is no longer QUOTED a target, only told
   * the truth about where their case stands.
   */
  if (sla.resolutionBreached || sla.firstResponseBreached) {
    return "This one is taking longer than usual. It has been prioritised, and you'll see every update here.";
  }
  return "We're looking into this. You'll see every update here as soon as we have it.";
}
