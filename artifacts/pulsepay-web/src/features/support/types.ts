/**
 * Shapes returned by the support case API.
 *
 * Mirrors what the server sends deliberately rather than reusing the database
 * row types: the customer endpoints return a narrowed view (no internal status, no
 * assignee, no internal notes) and the client should not be able to reference a
 * field the API does not send.
 */

export type CustomerTicketStep =
  | "submitted"
  | "under_review"
  | "waiting_for_you"
  | "checking_provider"
  | "escalated"
  | "resolved"
  | "declined";

export interface TicketMessage {
  id: number;
  author: "customer" | "agent" | "ai" | "system";
  authorName: string;
  body: string;
  createdAt: string;
}

export interface TicketTimelineEntry {
  type: string;
  status: string | null;
  detail: string | null;
  createdAt: string;
}

export interface AttachedTransaction {
  reference: string | null;
  type: string | null;
  amount: string | null;
  status: string | null;
  date: string | null;
  counterparty: string | null;
}

export interface SupportTicket {
  reference: string;
  subject: string;
  category: string;
  categoryLabel: string;
  issueType: string;
  issueLabel: string;
  description: string;
  status: CustomerTicketStep;
  statusLabel: string;
  statusHelp: string;
  journey: CustomerTicketStep[];
  createdAt: string;
  updatedAt: string;
  resolution: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  canReopen: boolean;
  reopensRemaining: number;
  /*
   * `assistantAvailable` is gone from here and from the server DTO. It gated an "Ask PulsePay
   * Support" box that posted to a route returning HTTP 410, plus a "Talk to a human" button
   * asking for the agent every case is already routed to on creation. A case is a record you
   * follow; the conversation lives in the assistant, which has its own handoff.
   */
  transaction: AttachedTransaction | null;
}

export interface SupportTicketDetail extends SupportTicket {
  messages: TicketMessage[];
  timeline: TicketTimelineEntry[];
}

export interface SupportIssue {
  id: string;
  label: string;
  sensitive?: boolean;
}

export interface SupportCategory {
  id: string;
  label: string;
  hint?: string;
  issues: SupportIssue[];
}
