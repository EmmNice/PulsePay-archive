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
 * queue; they need a small, honest set of states they can act on.
 * `customerFacing()` collapses the internal set into that public vocabulary, and
 * `customerFacingForTicket()` layers on the two things that depend on more than the
 * bare status: a closed case's real disposition (resolved vs declined) and the
 * deliberately-cautious wording a fraud report gets.
 *
 * ## The internal set
 *
 * `AWAITING_PROVIDER` and `REJECTED` exist so the customer-facing vocabulary the
 * business asked for has an authoritative state to derive from — the rule is that
 * the customer status is NEVER a manually-maintained display flag, it is always a
 * projection of the stored internal status (plus, for the two cases above, the
 * stored resolution and category). `AWAITING_PROVIDER` is "the ball is with 9PSB"
 * — a real, common state for a payments platform powered by a bank, and the honest
 * thing to tell a customer whose money is sitting in a partner's queue. `REJECTED`
 * is a disposition distinct from `RESOLVED`: the case was investigated and the
 * requested resolution could not be approved. It is NOT `CLOSED` — a decline can be
 * pushed back on, and the customer is told that.
 */

import { findResolutionOutcome } from "./resolution.js";

export const TICKET_STATUSES = [
  "SUBMITTED",
  "RECEIVED",
  "UNDER_REVIEW",
  "ACTION_REQUIRED",
  "AWAITING_PROVIDER",
  "ESCALATED",
  "RESOLVED",
  "REJECTED",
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
 *
 * The three "in progress" states (UNDER_REVIEW, ACTION_REQUIRED, AWAITING_PROVIDER)
 * flow freely between one another and to ESCALATED, because a case genuinely moves
 * back and forth — you ask the customer something, they reply, you send it to the
 * partner bank, it comes back. RESOLVED and REJECTED are dispositions reachable
 * from any active state; both can return to UNDER_REVIEW (a resolved case reopened,
 * a decline disputed) and both can be CLOSED. Only CLOSED is terminal.
 */
const TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  SUBMITTED: ["RECEIVED", "UNDER_REVIEW", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  RECEIVED: ["UNDER_REVIEW", "ACTION_REQUIRED", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  UNDER_REVIEW: ["ACTION_REQUIRED", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  // Waiting on the customer. Their reply moves it back to UNDER_REVIEW.
  ACTION_REQUIRED: ["UNDER_REVIEW", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  // Waiting on the partner bank / provider. The requery result moves it on.
  AWAITING_PROVIDER: ["UNDER_REVIEW", "ACTION_REQUIRED", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  ESCALATED: ["UNDER_REVIEW", "ACTION_REQUIRED", "AWAITING_PROVIDER", "RESOLVED", "REJECTED", "CLOSED"],
  // Reopening returns to UNDER_REVIEW: someone must look again before it can be
  // resolved a second time.
  RESOLVED: ["UNDER_REVIEW", "CLOSED"],
  // A decline is not the end of the road. The customer can dispute it, which sends
  // it back for another look; otherwise it closes.
  REJECTED: ["UNDER_REVIEW", "CLOSED"],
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

/**
 * Statuses that mean the case has reached a disposition and the service clock has
 * stopped. RESOLVED, REJECTED and CLOSED all count: the case is done being worked,
 * whatever the outcome. Used by the SLA evaluator and the "open" queue.
 */
export function isSettled(status: TicketStatus): boolean {
  return status === "RESOLVED" || status === "REJECTED" || status === "CLOSED";
}

/** The statuses the operator queue counts as "open work". */
export const OPEN_STATUSES: readonly TicketStatus[] = [
  "SUBMITTED",
  "RECEIVED",
  "UNDER_REVIEW",
  "ACTION_REQUIRED",
  "AWAITING_PROVIDER",
  "ESCALATED",
];

/**
 * The customer-visible step vocabulary.
 *
 * This is the exact set the business specified, and it is deliberately small.
 * `waiting_for_you` and `checking_provider` name who the case is waiting on in
 * words a customer understands; `escalated` is now shown (it used to be hidden as
 * "under review", but a customer being told their case has been escalated is
 * reassuring, not alarming); `declined` is the honest word for a disposition that
 * did not go the customer's way.
 *
 * There is no `received` and no `closed` here: a just-filed case reads as
 * "submitted", and a closed case reads by its real disposition — "resolved" or
 * "declined" — never as a bare "closed" that hides whether the customer got what
 * they asked for.
 */
export type CustomerFacingStep =
  | "submitted"
  | "under_review"
  | "waiting_for_you"
  | "checking_provider"
  | "escalated"
  | "resolved"
  | "declined";

export interface CustomerFacingStatus {
  /** Simple label for the customer. */
  label: string;
  /** Which step of the customer-visible journey this is. */
  step: CustomerFacingStep;
  /** One sentence the customer can act on. */
  help: string;
}

/**
 * The customer-visible view of an internal status — status only.
 *
 * This is the base projection. It is correct for every active state. Two states
 * need more than the bare status to project honestly — CLOSED (was it resolved or
 * declined?) and any state on a fraud report (which gets deliberately cautious
 * wording) — and those are handled by `customerFacingForTicket()`, which every
 * customer-facing surface uses. This bare version is used where only a status is
 * to hand, e.g. labelling a timeline entry in the admin console.
 *
 * CLOSED here defaults to the "resolved" presentation, because the overwhelming
 * majority of closed cases are resolved-and-confirmed; `customerFacingForTicket`
 * corrects the minority that were closed after a decline.
 */
export function customerFacing(status: TicketStatus): CustomerFacingStatus {
  switch (status) {
    /*
     * "Your ticket has been passed to support." — the requested sentence, in the place where it
     * is TRUE. It was asked for on the report form, which is before the customer has submitted
     * anything; the form now carries the short present-tense version ("This goes straight to our
     * support team.") and this is the confirmation the customer lands on immediately after
     * submitting, since `create.tsx` replaces the form with the case screen on success.
     *
     * Short on purpose: "no long talk". A customer who has just described a problem with their
     * money wants to know it reached a person, and nothing else.
     */
    case "SUBMITTED":
      return {
        label: "Submitted",
        step: "submitted",
        help: "Your ticket has been passed to support.",
      };
    case "RECEIVED":
      return {
        label: "Submitted",
        step: "submitted",
        help: "Your ticket has been passed to support. Our team will review it shortly.",
      };
    case "UNDER_REVIEW":
      return {
        label: "Under Review",
        step: "under_review",
        help: "We're reviewing your report.",
      };
    case "ACTION_REQUIRED":
      return {
        label: "Waiting for You",
        step: "waiting_for_you",
        help: "We need some information from you to continue.",
      };
    /*
     * ── A third-party leak nobody had reported yet ────────────────────────────
     *
     * This said "Checking With Provider" / "We're checking this transaction with our payment
     * partner." It is the single most explicit statement in the product that PulsePay is a
     * middleman waiting on somebody else — and it is shown to a customer who has just complained
     * about their money, which is the worst possible moment to tell them their money is at a
     * company they have never heard of and cannot contact.
     *
     * The internal status name is unchanged: `AWAITING_PROVIDER` is what it is, and operators
     * need that word. Only what the customer reads changes. `step` is left alone because the
     * mobile progress tracker keys off it.
     */
    case "AWAITING_PROVIDER":
      return {
        label: "Being Checked",
        step: "checking_provider",
        help: "We're checking this transaction and will update you as soon as we have an answer.",
      };
    case "ESCALATED":
      return {
        label: "Escalated",
        step: "escalated",
        help: "Your report has been escalated for further review.",
      };
    case "RESOLVED":
      return {
        label: "Resolved",
        step: "resolved",
        help: "Your report has been resolved.",
      };
    case "REJECTED":
      return {
        label: "Declined",
        step: "declined",
        help: "We reviewed your report and could not approve the requested resolution.",
      };
    case "CLOSED":
      return {
        label: "Resolved",
        step: "resolved",
        help: "Your report has been resolved.",
      };
  }
}

/** The shape `customerFacingForTicket` needs. A ticket row satisfies it. */
export interface TicketFacingInput {
  status: TicketStatus | string;
  category?: string | null;
  issueType?: string | null;
  resolutionCode?: string | null;
}

/**
 * True for the reports we must be careful how we describe: a fraud claim or an
 * unauthorised-transaction claim.
 *
 * While one of these is open we must not imply we have concluded anything — least
 * of all that a transaction was fraudulent. The wording stays neutral ("we're
 * reviewing this and may contact you") until an agent records an actual outcome.
 */
function isFraudReport(t: TicketFacingInput): boolean {
  return (
    t.category === "security" &&
    (t.issueType === "fraud" || t.issueType === "unauthorised_transaction")
  );
}

/** The neutral line a fraud/unauthorised report gets while it is being worked. */
const FRAUD_IN_PROGRESS_HELP =
  "We're reviewing this report and may contact you if we need more information.";

/**
 * The customer-visible status for a whole ticket.
 *
 * Two things this does that the status-only projection cannot:
 *
 *  1. **CLOSED disambiguation.** A closed case is shown by what actually happened.
 *     If it was closed on a decline outcome (an outcome that was not upheld and
 *     issued no refund), the customer sees "Declined"; otherwise "Resolved". The
 *     signal is the stored `resolutionCode`, so this remains a projection of
 *     authoritative state, never a separate flag.
 *
 *  2. **Fraud wording.** While a fraud/unauthorised report is being worked, the
 *     help text stays deliberately neutral — we do not tell a customer their
 *     transaction was fraudulent, or confirmed as anything, before the
 *     investigation has established it.
 *
 * This is the function every customer-facing surface should use. `customerFacing`
 * remains for the rare caller that has only a status.
 */
export function customerFacingForTicket(ticket: TicketFacingInput): CustomerFacingStatus {
  const status = ticket.status as TicketStatus;

  if (status === "CLOSED") {
    const outcome = findResolutionOutcome(ticket.resolutionCode);
    // A decline: investigated, not upheld, nothing refunded.
    if (outcome && !outcome.upheld && !outcome.refundIssued) {
      return {
        label: "Declined",
        step: "declined",
        help: "We reviewed your report and could not approve the requested resolution.",
      };
    }
    return customerFacing("CLOSED");
  }

  const base = customerFacing(status);

  // Neutral wording for an open fraud/unauthorised report.
  if (
    isFraudReport(ticket) &&
    (base.step === "under_review" || base.step === "escalated" || base.step === "checking_provider")
  ) {
    return { ...base, help: FRAUD_IN_PROGRESS_HELP };
  }

  return base;
}

/**
 * The steps shown in the customer's progress tracker, in order.
 *
 * Three points on the line — filed, being looked at, done. The in-between states
 * (`waiting_for_you`, `checking_provider`, `escalated`) are presented ON the
 * "under review" point rather than as extra dots, because they are all "someone is
 * dealing with it", just waiting on a different party; a separate dot for each
 * would imply forward progress that has not happened. `declined` is a terminal
 * end-state shown in place of `resolved`.
 */
export const CUSTOMER_JOURNEY: CustomerFacingStep[] = ["submitted", "under_review", "resolved"];

/**
 * How many times a customer may reopen one resolved-or-declined case.
 *
 * Bounded rather than unlimited: repeated reopening of the same case keeps it out
 * of the closed queue forever and is usually a sign the case needs a fresh
 * investigation, not another round on the old one. On the third attempt the
 * customer is directed to raise a new ticket, which the agent can link.
 */
export const MAX_REOPENS = 2;
