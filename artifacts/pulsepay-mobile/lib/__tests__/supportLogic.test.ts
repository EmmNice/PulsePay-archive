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

const JOURNEY: CustomerTicketStep[] = ['submitted', 'received', 'under_review', 'resolved'];

describe('isOpenTicket / partitionTickets', () => {
  it('treats the four working steps as open', () => {
    for (const s of ['submitted', 'received', 'under_review', 'action_required'] as CustomerTicketStep[]) {
      expect(isOpenTicket(s), s).toBe(true);
    }
  });
  it('treats resolved and closed as not open', () => {
    expect(isOpenTicket('resolved')).toBe(false);
    expect(isOpenTicket('closed')).toBe(false);
  });
  it('splits a list into open and past, preserving order', () => {
    const tickets = [
      { status: 'submitted' as const, id: 1 },
      { status: 'resolved' as const, id: 2 },
      { status: 'action_required' as const, id: 3 },
      { status: 'closed' as const, id: 4 },
    ];
    const { open, past } = partitionTickets(tickets);
    expect(open.map((t) => t.id)).toEqual([1, 3]);
    expect(past.map((t) => t.id)).toEqual([2, 4]);
  });
});

describe('ticketStatusTone', () => {
  it('maps resolved/closed to success', () => {
    expect(ticketStatusTone('resolved')).toBe('success');
    expect(ticketStatusTone('closed')).toBe('success');
  });
  it('maps action_required to warning', () => {
    expect(ticketStatusTone('action_required')).toBe('warning');
  });
  it('maps in-progress steps to info', () => {
    expect(ticketStatusTone('submitted')).toBe('info');
    expect(ticketStatusTone('under_review')).toBe('info');
  });
});

describe('computeProgress', () => {
  it('marks earlier steps done and the current step active', () => {
    const { steps } = computeProgress('under_review', JOURNEY);
    expect(steps.map((s) => s.done)).toEqual([true, true, false, false]);
    expect(steps.map((s) => s.active)).toEqual([false, false, true, false]);
  });

  it('renders action_required on the under-review step with its own label', () => {
    const { steps } = computeProgress('action_required', JOURNEY);
    const active = steps.find((s) => s.active);
    expect(active?.step).toBe('under_review');
    expect(active?.label).toBe(STEP_LABELS.action_required);
  });

  it('marks every step done for a closed case', () => {
    const { steps } = computeProgress('closed', JOURNEY);
    expect(steps.every((s) => s.done)).toBe(true);
    expect(steps.some((s) => s.active)).toBe(false);
  });

  it('produces a screen-reader summary', () => {
    expect(computeProgress('resolved', JOURNEY).summary).toBe('Case status: Resolved');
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
