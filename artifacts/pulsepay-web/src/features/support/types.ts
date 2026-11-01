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
  canConfirm?: boolean;
  isClosed?: boolean;
  reopenLimitReached?: boolean;
  satisfactionAnswered?: boolean;
  /** True on a new report, and later while support has asked the customer for a file. */
  canAddAttachments?: boolean;
  transaction: AttachedTransaction | null;
}

export interface TicketAttachment {
  id: number;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface SupportTicketDetail extends SupportTicket {
  messages: TicketMessage[];
  timeline: TicketTimelineEntry[];
  attachments?: TicketAttachment[];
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
