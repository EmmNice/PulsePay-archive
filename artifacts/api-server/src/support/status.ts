/**
 * Support case status model.
 *
 * One vocabulary replacing three. Before this, `support_messages` used
 * open/resolved, `chat_rooms` used open/pending/resolved/reopened, and `disputes`
 * used PENDING/INVESTIGATING/RESOLVED/REJECTED — so "how many open cases are
 * there" had three different answers and no screen could show them together.
 *
 * The internal status is richer than what the customer sees. A customer does not
 * need to know whether their case is with the first-line agent or an escalation
 * queue; they need to know whether anyone is looking at it and whether it is
 * waiting on them. `customerFacing()` collapses the internal set accordingly.
 */

export const TICKET_STATUSES = [
  "SUBMITTED",
  "RECEIVED",
  "UNDER_REVIEW",
  "ACTION_REQUIRED",
  "ESCALATED",
  "RESOLVED",
  "CLOSED",
] as const;

export type TicketStatus = (typeof TICKET_STATUSES)[number];

export function isTicketStatus(value: string): value is TicketStatus {
  return (TICKET_STATUSES as readonly string[]).includes(value);
}

/**
 * Legal transitions.
 *
 * Enforced server-side because an illegal jump is a data-integrity problem, not a
 * UI one: a ticket that goes straight from SUBMITTED to CLOSED leaves a customer
 * with no record of anyone having looked at it, and a RESOLVED ticket that can
 * silently return to SUBMITTED loses the resolution.
 */
const TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  SUBMITTED: ["RECEIVED", "UNDER_REVIEW", "ESCALATED", "RESOLVED", "CLOSED"],
  RECEIVED: ["UNDER_REVIEW", "ACTION_REQUIRED", "ESCALATED", "RESOLVED", "CLOSED"],
  UNDER_REVIEW: ["ACTION_REQUIRED", "ESCALATED", "RESOLVED", "CLOSED"],
  // Waiting on the customer. Their reply moves it back to UNDER_REVIEW.
  ACTION_REQUIRED: ["UNDER_REVIEW", "ESCALATED", "RESOLVED", "CLOSED"],
  ESCALATED: ["UNDER_REVIEW", "ACTION_REQUIRED", "RESOLVED", "CLOSED"],
  // Reopening returns to UNDER_REVIEW: someone must look again before it can be
  // resolved a second time.
  RESOLVED: ["UNDER_REVIEW", "CLOSED"],
  // Terminal. A closed case is reopened by creating a linked ticket, not by
  // rewriting history.
  CLOSED: [],
};

export function canTransition(from: TicketStatus, to: TicketStatus): boolean {
  if (from === to) return true;
  return TRANSITIONS[from].includes(to);
}

export function allowedTransitions(from: TicketStatus): readonly TicketStatus[] {
  return TRANSITIONS[from];
}

/** Statuses that mean "no longer being worked". */
export function isTerminal(status: TicketStatus): boolean {
  return status === "CLOSED";
}

export interface CustomerFacingStatus {
  /** Simple label for the customer. */
  label: string;
  /** Which step of the customer-visible journey this is. */
  step: "submitted" | "received" | "under_review" | "action_required" | "resolved" | "closed";
  /** One sentence the customer can act on. */
  help: string;
}

/**
 * The customer-visible view of an internal status.
 *
 * ESCALATED deliberately presents as "Under review". Telling a customer their
 * case has been escalated invites the question "escalated to whom, and why
 * wasn't it handled the first time" while changing nothing they can act on — the
 * internal status still drives the admin queue, and the timeline records the
 * escalation for anyone who asks.
 */
export function customerFacing(status: TicketStatus): CustomerFacingStatus {
  switch (status) {
    case "SUBMITTED":
      return {
        label: "Submitted",
        step: "submitted",
        help: "We have your report and it is queued for our support team.",
      };
    case "RECEIVED":
      return {
        label: "Received",
        step: "received",
        help: "Our support team has your case and will begin reviewing it shortly.",
      };
    case "UNDER_REVIEW":
    case "ESCALATED":
      return {
        label: "Under review",
        step: "under_review",
        help: "Our team is investigating. We will update you here as soon as we know more.",
      };
    case "ACTION_REQUIRED":
      return {
        label: "Action required",
        step: "action_required",
        help: "We need something from you before we can continue. See the latest message below.",
      };
    case "RESOLVED":
      return {
        label: "Resolved",
        step: "resolved",
        help: "We believe this is resolved. If it is not, you can reopen this case.",
      };
    case "CLOSED":
      return {
        label: "Closed",
        step: "closed",
        help: "This case is closed. Its full history stays available here.",
      };
  }
}

/** The four steps shown in the customer's progress tracker, in order. */
export const CUSTOMER_JOURNEY: CustomerFacingStatus["step"][] = [
  "submitted",
  "received",
  "under_review",
  "resolved",
];

/**
 * How many times a customer may reopen one resolved case.
 *
 * Bounded rather than unlimited: repeated reopening of the same case keeps it out
 * of the closed queue forever and is usually a sign the case needs a fresh
 * investigation, not another round on the old one. On the third attempt the
 * customer is directed to raise a new ticket, which the agent can link.
 */
export const MAX_REOPENS = 2;
