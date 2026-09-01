/**
 * Support-case presentation logic — pure, no React Native imports, so the
 * status/journey/validation rules are unit-tested without a device.
 *
 * Types mirror what the customer support API returns (see the web app's
 * features/support/types.ts). They are a narrowed view: no internal status, no
 * assignee, no internal notes — the client cannot reference a field the API does
 * not send.
 */

export type CustomerTicketStep =
  | 'submitted'
  | 'received'
  | 'under_review'
  | 'action_required'
  | 'resolved'
  | 'closed';

export interface TicketMessage {
  id: number;
  author: 'customer' | 'agent' | 'ai' | 'system';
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

/** Customer-facing labels for each case step. */
export const STEP_LABELS: Record<CustomerTicketStep, string> = {
  submitted: 'Submitted',
  received: 'Received',
  under_review: 'Under review',
  action_required: 'Action required',
  resolved: 'Resolved',
  closed: 'Closed',
};

/** The steps that mean "still being worked" — everything else is a past case. */
const OPEN_STEPS: ReadonlySet<CustomerTicketStep> = new Set<CustomerTicketStep>([
  'submitted',
  'received',
  'under_review',
  'action_required',
]);

export function isOpenTicket(step: CustomerTicketStep): boolean {
  return OPEN_STEPS.has(step);
}

/** Split a ticket list into the Open and Past tabs, preserving order. */
export function partitionTickets<T extends { status: CustomerTicketStep }>(
  tickets: T[],
): { open: T[]; past: T[] } {
  const open: T[] = [];
  const past: T[] = [];
  for (const t of tickets) {
    if (isOpenTicket(t.status)) open.push(t);
    else past.push(t);
  }
  return { open, past };
}

export type TicketTone = 'success' | 'warning' | 'info';

/** Badge tone for a case step. `info` maps to the brand primary in the UI. */
export function ticketStatusTone(step: CustomerTicketStep): TicketTone {
  if (step === 'resolved' || step === 'closed') return 'success';
  if (step === 'action_required') return 'warning';
  return 'info';
}

export interface ProgressStep {
  step: CustomerTicketStep;
  label: string;
  done: boolean;
  active: boolean;
}

/**
 * The case tracker state.
 *
 * `action_required` is displayed ON the under-review step rather than as a fifth
 * dot: it is the same stage, just waiting on the customer, and a separate step
 * would imply progress that has not happened. A closed case reads as fully
 * complete (every step done), because showing the last dot as "active" implied
 * work still in progress on a case nobody is working.
 */
export function computeProgress(
  current: CustomerTicketStep,
  journey: CustomerTicketStep[],
): { steps: ProgressStep[]; summary: string } {
  const effective: CustomerTicketStep = current === 'action_required' ? 'under_review' : current;
  const isFinished = current === 'closed';
  const currentIndex = isFinished ? journey.length : journey.indexOf(effective);

  const steps: ProgressStep[] = journey.map((step, index) => {
    const done = index < currentIndex;
    const active = index === currentIndex;
    const label =
      active && current === 'action_required' ? STEP_LABELS.action_required : STEP_LABELS[step];
    return { step, label, done, active };
  });

  return { steps, summary: `Case status: ${STEP_LABELS[current]}` };
}

/** The message authors that render as a chat bubble (system rows are centred). */
export function messageAuthorLabel(author: TicketMessage['author'], authorName: string): string {
  // The byline a customer reads on a case thread. PulseAssist is the engine, not the
  // name the customer is talking to — that is PulsePay Support everywhere.
  if (author === 'ai') return 'PulsePay Support';
  if (author === 'customer') return 'You';
  return authorName;
}

export interface TicketDraft {
  category: string;
  issueType: string;
  description: string;
  subject?: string;
}

export interface TicketDraftValidation {
  valid: boolean;
  descriptionLength: number;
  /** True once the description clears the server's 10-character minimum. */
  descriptionLongEnough: boolean;
  missing: Array<'category' | 'issueType' | 'description'>;
}

/**
 * Mirror of the server's create-ticket validation, so the Submit button is only
 * enabled for a request that will succeed. The server requires a category, an
 * issue type and a description of at least 10 characters (trimmed).
 */
export function validateTicketDraft(draft: TicketDraft): TicketDraftValidation {
  const description = (draft.description ?? '').trim();
  const missing: TicketDraftValidation['missing'] = [];
  if (!draft.category) missing.push('category');
  if (!draft.issueType) missing.push('issueType');
  if (description.length < 10) missing.push('description');

  return {
    valid: missing.length === 0,
    descriptionLength: description.length,
    descriptionLongEnough: description.length >= 10,
    missing,
  };
}

/** Whether the chosen issue routes straight to a human (skips the assistant). */
export function issueIsSensitive(category: SupportCategory | undefined, issueId: string): boolean {
  if (!category) return false;
  if (category.id === 'security') return true;
  return category.issues.find((i) => i.id === issueId)?.sensitive ?? false;
}
