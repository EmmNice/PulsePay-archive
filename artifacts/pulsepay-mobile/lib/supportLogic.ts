export type CustomerTicketStep =
  | 'submitted'
  | 'under_review'
  | 'waiting_for_you'
  | 'checking_provider'
  | 'escalated'
  | 'resolved'
  | 'declined';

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
  internalReference?: string | null;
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
  transaction: AttachedTransaction | null;
}

export interface SupportTicketDetail extends SupportTicket {
  messages: TicketMessage[];
  timeline: TicketTimelineEntry[];
  /** Files the customer attached. Absent from older servers. */
  attachments?: import('./supportAttachments').TicketAttachment[];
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

export const STEP_LABELS: Record<CustomerTicketStep, string> = {
  submitted: 'Submitted',
  under_review: 'Under Review',
  waiting_for_you: 'Waiting for You',
  checking_provider: 'Being Checked',
  escalated: 'Escalated',
  resolved: 'Resolved',
  declined: 'Declined',
};

const OPEN_STEPS: ReadonlySet<CustomerTicketStep> = new Set<CustomerTicketStep>([
  'submitted',
  'under_review',
  'waiting_for_you',
  'checking_provider',
  'escalated',
]);

export function isOpenTicket(step: CustomerTicketStep): boolean {
  return OPEN_STEPS.has(step);
}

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

export function ticketStatusTone(step: CustomerTicketStep): TicketTone {
  if (step === 'resolved') return 'success';
  if (step === 'declined' || step === 'waiting_for_you') return 'warning';
  return 'info';
}

export interface ProgressStep {
  step: CustomerTicketStep;
  label: string;
  done: boolean;
  active: boolean;
}

const IN_REVIEW_STEPS: ReadonlySet<CustomerTicketStep> = new Set<CustomerTicketStep>([
  'under_review',
  'waiting_for_you',
  'checking_provider',
  'escalated',
]);

export function computeProgress(
  current: CustomerTicketStep,
  journey: CustomerTicketStep[],
): { steps: ProgressStep[]; summary: string } {
  const isDeclined = current === 'declined';
  const isFinished = current === 'resolved' || isDeclined;
  const effective: CustomerTicketStep = IN_REVIEW_STEPS.has(current) ? 'under_review' : current;
  const currentIndex = isFinished ? journey.length : journey.indexOf(effective);

  const steps: ProgressStep[] = journey.map((step, index) => {
    const done = index < currentIndex;
    const active = index === currentIndex;
    let label = STEP_LABELS[step];
    if (active && IN_REVIEW_STEPS.has(current) && current !== 'under_review') {
      label = STEP_LABELS[current];
    }
    if (step === 'resolved' && isDeclined) label = STEP_LABELS.declined;
    return { step, label, done, active };
  });

  return { steps, summary: `Case status: ${STEP_LABELS[current]}` };
}

export function messageAuthorLabel(author: TicketMessage['author'], authorName: string): string {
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
  descriptionLongEnough: boolean;
  missing: Array<'category' | 'issueType' | 'description'>;
}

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

export function issueIsSensitive(category: SupportCategory | undefined, issueId: string): boolean {
  if (!category) return false;
  if (category.id === 'security') return true;
  return category.issues.find((i) => i.id === issueId)?.sensitive ?? false;
}
