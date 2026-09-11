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
  /**
   * The customer-facing reference, `REF-PP-<id>`.
   *
   * Was `wallet_transaction_reference` — a raw UUID that wrapped onto two lines under a header
   * reading "Case PP-541461". See `support/customerReference.ts` on the server.
   */
  reference: string | null;
  /** The UUID, still sent because older receipts and emails carry it. Shown only on request. */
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
  /*
   * ── THE THREE FLAGS THE SCREEN USED TO GUESS ────────────────────────────────
   *
   * `status` is the customer-facing STEP, and the server maps the internal `CLOSED` onto the step
   * `resolved`. That produced the reported screen: a closed case rendered a primary "This is resolved"
   * button that could only ever 409, and the "reopened the maximum number of times" sentence fired for
   * any closed case even when the count was zero.
   *
   * So the server now states these outright instead of the client inferring them from a presentation
   * value. Optional, so an older app against a newer server — or the reverse — degrades rather than
   * crashing.
   */
  canConfirm?: boolean;
  isClosed?: boolean;
  reopenLimitReached?: boolean;
  /** Whether "was your issue resolved?" has been answered, so it is asked once. */
  satisfactionAnswered?: boolean;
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

/**
 * Customer-facing labels for each case step.
 *
 * The server sends `statusLabel` too and it is the source of truth; these mirror
 * it so the progress tracker (which is drawn from the step, not the label) reads
 * the same words. They must stay in step with the server's `customerFacing()`.
 */
export const STEP_LABELS: Record<CustomerTicketStep, string> = {
  submitted: 'Submitted',
  under_review: 'Under Review',
  waiting_for_you: 'Waiting for You',
  /*
   * Not "Checking With Provider". The step key keeps its internal name — renaming it would touch
   * the server contract for no customer benefit — but the customer reads that PulsePay is
   * checking, not that PulsePay is asking somebody else. Mirrors `customerFacing()` in
   * `support/status.ts`, which these labels are required to stay in step with.
   */
  checking_provider: 'Being Checked',
  escalated: 'Escalated',
  resolved: 'Resolved',
  declined: 'Declined',
};

/** The steps that mean "still being worked" — everything else is a past case. */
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
  if (step === 'resolved') return 'success';
  // A decline is a completed-but-unfavourable outcome, and "waiting for you" needs
  // the customer to act — both read as caution rather than the neutral brand tone.
  if (step === 'declined' || step === 'waiting_for_you') return 'warning';
  return 'info';
}

export interface ProgressStep {
  step: CustomerTicketStep;
  label: string;
  done: boolean;
  active: boolean;
}

/**
 * The steps that all sit ON the "under review" point of the tracker.
 *
 * `waiting_for_you`, `checking_provider` and `escalated` are all "someone is
 * dealing with it", just waiting on a different party. They are shown on the
 * review dot rather than as extra dots, because a separate dot for each would
 * imply forward progress that has not happened.
 */
const IN_REVIEW_STEPS: ReadonlySet<CustomerTicketStep> = new Set<CustomerTicketStep>([
  'under_review',
  'waiting_for_you',
  'checking_provider',
  'escalated',
]);

/**
 * The case tracker state.
 *
 * The interim states collapse onto the review dot (see `IN_REVIEW_STEPS`), and the
 * dot's label says what stage the case is at, so a customer whose transaction is being
 * verified sees "Being Checked" on the middle step rather than a bare "Under Review"
 * — without being told whose desk it is sitting on. A finished case (resolved OR declined) reads as fully
 * complete — every dot done — because showing the last dot as "active" implied work
 * still in progress on a case nobody is working. A declined case shows its final
 * dot as "Declined" rather than "Resolved".
 */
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
    // On the review dot, name the party we're waiting on.
    if (active && IN_REVIEW_STEPS.has(current) && current !== 'under_review') {
      label = STEP_LABELS[current];
    }
    // A declined case's final dot reads "Declined", not "Resolved".
    if (step === 'resolved' && isDeclined) label = STEP_LABELS.declined;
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
