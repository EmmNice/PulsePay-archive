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

const TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  SUBMITTED: ["RECEIVED", "UNDER_REVIEW", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  RECEIVED: ["UNDER_REVIEW", "ACTION_REQUIRED", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  UNDER_REVIEW: ["ACTION_REQUIRED", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  ACTION_REQUIRED: ["UNDER_REVIEW", "AWAITING_PROVIDER", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  AWAITING_PROVIDER: ["UNDER_REVIEW", "ACTION_REQUIRED", "ESCALATED", "RESOLVED", "REJECTED", "CLOSED"],
  ESCALATED: ["UNDER_REVIEW", "ACTION_REQUIRED", "AWAITING_PROVIDER", "RESOLVED", "REJECTED", "CLOSED"],
  RESOLVED: ["UNDER_REVIEW", "CLOSED"],
  REJECTED: ["UNDER_REVIEW", "CLOSED"],
  CLOSED: [],
};

export function canTransition(from: TicketStatus, to: TicketStatus): boolean {
  if (from === to) return true;
  return TRANSITIONS[from].includes(to);
}

export function allowedTransitions(from: TicketStatus): readonly TicketStatus[] {
  return TRANSITIONS[from];
}

export function isTerminal(status: TicketStatus): boolean {
  return status === "CLOSED";
}

export function isSettled(status: TicketStatus): boolean {
  return status === "RESOLVED" || status === "REJECTED" || status === "CLOSED";
}

export const OPEN_STATUSES: readonly TicketStatus[] = [
  "SUBMITTED",
  "RECEIVED",
  "UNDER_REVIEW",
  "ACTION_REQUIRED",
  "AWAITING_PROVIDER",
  "ESCALATED",
];

export type CustomerFacingStep =
  | "submitted"
  | "under_review"
  | "waiting_for_you"
  | "checking_provider"
  | "escalated"
  | "resolved"
  | "declined";

export interface CustomerFacingStatus {
  label: string;
  step: CustomerFacingStep;
  help: string;
}

export function customerFacing(status: TicketStatus): CustomerFacingStatus {
  switch (status) {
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
        help: "We've emailed you about what we need. Reply to that email and we'll carry on.",
      };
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

export interface TicketFacingInput {
  status: TicketStatus | string;
  category?: string | null;
  issueType?: string | null;
  resolutionCode?: string | null;
}

function isFraudReport(t: TicketFacingInput): boolean {
  return (
    t.category === "security" &&
    (t.issueType === "fraud" || t.issueType === "unauthorised_transaction")
  );
}

const FRAUD_IN_PROGRESS_HELP =
  "We're reviewing this report and may contact you if we need more information.";

export function customerFacingForTicket(ticket: TicketFacingInput): CustomerFacingStatus {
  const status = ticket.status as TicketStatus;

  if (status === "CLOSED") {
    const outcome = findResolutionOutcome(ticket.resolutionCode);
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

  if (
    isFraudReport(ticket) &&
    (base.step === "under_review" || base.step === "escalated" || base.step === "checking_provider")
  ) {
    return { ...base, help: FRAUD_IN_PROGRESS_HELP };
  }

  return base;
}

export const CUSTOMER_JOURNEY: CustomerFacingStep[] = ["submitted", "under_review", "resolved"];

export const MAX_REOPENS = 2;
