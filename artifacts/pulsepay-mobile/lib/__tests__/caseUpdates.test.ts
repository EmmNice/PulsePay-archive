import { describe, expect, it } from 'vitest';
import { buildCaseUpdates, reopenReasonFor } from '../supportLogic';

const at = (min: number) => new Date(Date.UTC(2026, 9, 28, 9, min)).toISOString();

describe('the case updates a customer sees', () => {
  const updates = buildCaseUpdates({
    timeline: [
      { type: 'created', status: 'Submitted', detail: null, createdAt: at(0) },
      { type: 'status_changed', status: 'Submitted', detail: null, createdAt: at(0) },
      { type: 'assigned', status: null, detail: 'Assigned to Sade', createdAt: at(5) },
      { type: 'status_changed', status: 'Under Review', detail: 'internal words', createdAt: at(5) },
      { type: 'status_changed', status: 'Waiting for You', detail: null, createdAt: at(10) },
      { type: 'resolved', status: 'Resolved', detail: null, createdAt: at(30) },
      { type: 'closed', status: 'Resolved', detail: null, createdAt: at(40) },
    ],
    messages: [
      { id: 1, author: 'customer', authorName: 'Ada', body: 'My transfer did not arrive.', createdAt: at(0) },
      { id: 2, author: 'agent', authorName: 'PulsePay Support', body: 'Please send the debit alert.', createdAt: at(10) },
      { id: 3, author: 'system', authorName: 'PulsePay', body: 'Email sent: action needed', createdAt: at(10) },
    ],
  });

  it('lists newest first', () => {
    expect(updates[0].title).toBe('Closed');
    expect(updates[updates.length - 1].title).toBe('Submitted');
  });

  it('shows each status once, and closed as its own step', () => {
    expect(updates.filter((u) => u.title === 'Submitted')).toHaveLength(1);
    expect(updates.map((u) => u.title)).toContain('Closed');
    expect(updates.map((u) => u.title)).toContain('Resolved');
  });

  it('includes what support wrote, and nothing written by staff for staff', () => {
    const fromSupport = updates.filter((u) => u.kind === 'support');
    expect(fromSupport.map((u) => u.body)).toEqual(['Please send the debit alert.']);
    const all = JSON.stringify(updates);
    expect(all).not.toContain('internal words');
    expect(all).not.toContain('Assigned to Sade');
    expect(all).not.toContain('Email sent');
  });

  it("leaves out the customer's own messages", () => {
    expect(JSON.stringify(updates)).not.toContain('My transfer did not arrive.');
  });
});

describe('reopening with one tap', () => {
  it('tells staff why, in a fixed sentence', () => {
    expect(reopenReasonFor(false)).toMatch(/still not resolved/);
    expect(reopenReasonFor(true)).toMatch(/disagrees/);
  });
});
