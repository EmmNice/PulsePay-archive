import { describe, expect, it } from 'vitest';
import {
  computeProgress,
  isOpenTicket,
  issueIsSensitive,
  messageAuthorLabel,
  partitionTickets,
  STEP_LABELS,
  ticketStatusTone,
  validateTicketDraft,
  type CustomerTicketStep,
  type SupportCategory,
} from '../supportLogic';

const JOURNEY: CustomerTicketStep[] = ['submitted', 'under_review', 'resolved'];

describe('isOpenTicket / partitionTickets', () => {
  it('treats the working steps as open', () => {
    for (const s of [
      'submitted',
      'under_review',
      'waiting_for_you',
      'checking_provider',
      'escalated',
    ] as CustomerTicketStep[]) {
      expect(isOpenTicket(s), s).toBe(true);
    }
  });
  it('treats resolved and declined as not open', () => {
    expect(isOpenTicket('resolved')).toBe(false);
    expect(isOpenTicket('declined')).toBe(false);
  });
  it('splits a list into open and past, preserving order', () => {
    const tickets = [
      { status: 'submitted' as const, id: 1 },
      { status: 'resolved' as const, id: 2 },
      { status: 'waiting_for_you' as const, id: 3 },
      { status: 'declined' as const, id: 4 },
    ];
    const { open, past } = partitionTickets(tickets);
    expect(open.map((t) => t.id)).toEqual([1, 3]);
    expect(past.map((t) => t.id)).toEqual([2, 4]);
  });
});

describe('ticketStatusTone', () => {
  it('maps resolved to success', () => {
    expect(ticketStatusTone('resolved')).toBe('success');
  });
  it('maps declined and waiting_for_you to warning', () => {
    expect(ticketStatusTone('declined')).toBe('warning');
    expect(ticketStatusTone('waiting_for_you')).toBe('warning');
  });
  it('maps in-progress steps to info', () => {
    expect(ticketStatusTone('submitted')).toBe('info');
    expect(ticketStatusTone('under_review')).toBe('info');
    expect(ticketStatusTone('checking_provider')).toBe('info');
    expect(ticketStatusTone('escalated')).toBe('info');
  });
});

describe('computeProgress', () => {
  it('marks earlier steps done and the current step active', () => {
    const { steps } = computeProgress('under_review', JOURNEY);
    expect(steps.map((s) => s.done)).toEqual([true, false, false]);
    expect(steps.map((s) => s.active)).toEqual([false, true, false]);
  });

  it('renders the interim states on the under-review step with their own label', () => {
    for (const step of ['waiting_for_you', 'checking_provider', 'escalated'] as CustomerTicketStep[]) {
      const { steps } = computeProgress(step, JOURNEY);
      const active = steps.find((s) => s.active);
      expect(active?.step).toBe('under_review');
      expect(active?.label).toBe(STEP_LABELS[step]);
    }
  });

  it('marks every step done for a resolved case', () => {
    const { steps } = computeProgress('resolved', JOURNEY);
    expect(steps.every((s) => s.done)).toBe(true);
    expect(steps.some((s) => s.active)).toBe(false);
  });

  it('marks a declined case finished and labels its final step Declined', () => {
    const { steps } = computeProgress('declined', JOURNEY);
    expect(steps.every((s) => s.done)).toBe(true);
    expect(steps.some((s) => s.active)).toBe(false);
    expect(steps[steps.length - 1].label).toBe(STEP_LABELS.declined);
  });

  it('produces a screen-reader summary', () => {
    expect(computeProgress('resolved', JOURNEY).summary).toBe('Case status: Resolved');
    expect(computeProgress('declined', JOURNEY).summary).toBe('Case status: Declined');
  });
});

describe('messageAuthorLabel', () => {
  it('labels ai as PulsePay Support and customer as You', () => {
    // Renamed deliberately: PulseAssist is the engine credited in "Powered by
    // PulseAssist", not a second brand for the customer to learn.
    expect(messageAuthorLabel('ai', 'Bot')).toBe('PulsePay Support');
    expect(messageAuthorLabel('ai', 'Bot')).not.toContain('PulseAssist');
    expect(messageAuthorLabel('customer', 'Ada')).toBe('You');
  });
  it('uses the author name for agents', () => {
    expect(messageAuthorLabel('agent', 'Tola from PulsePay')).toBe('Tola from PulsePay');
  });
});

describe('validateTicketDraft', () => {
  it('requires category, issue and a 10-char description', () => {
    const v = validateTicketDraft({ category: '', issueType: '', description: 'short' });
    expect(v.valid).toBe(false);
    expect(v.missing).toEqual(['category', 'issueType', 'description']);
  });

  it('passes once all three are satisfied', () => {
    const v = validateTicketDraft({
      category: 'transfer',
      issueType: 'delayed',
      description: 'This has enough detail to submit.',
    });
    expect(v.valid).toBe(true);
    expect(v.descriptionLongEnough).toBe(true);
    expect(v.missing).toEqual([]);
  });

  it('trims the description before measuring it', () => {
    const v = validateTicketDraft({ category: 'transfer', issueType: 'delayed', description: '   short   ' });
    expect(v.descriptionLength).toBe(5);
    expect(v.descriptionLongEnough).toBe(false);
    expect(v.missing).toContain('description');
  });
});

describe('issueIsSensitive', () => {
  const transfer: SupportCategory = {
    id: 'transfer',
    label: 'Transfer',
    issues: [
      { id: 'money_not_received', label: 'Not received', sensitive: true },
      { id: 'delayed', label: 'Delayed' },
    ],
  };
  const security: SupportCategory = {
    id: 'security',
    label: 'Security',
    issues: [{ id: 'password_reset', label: 'Cannot reset password' }],
  };

  it('is true for a flagged issue', () => {
    expect(issueIsSensitive(transfer, 'money_not_received')).toBe(true);
  });
  it('is false for an unflagged issue', () => {
    expect(issueIsSensitive(transfer, 'delayed')).toBe(false);
  });
  it('treats the whole security category as sensitive regardless of issue', () => {
    expect(issueIsSensitive(security, 'password_reset')).toBe(true);
  });
  it('is false when no category is selected', () => {
    expect(issueIsSensitive(undefined, 'anything')).toBe(false);
  });
});
