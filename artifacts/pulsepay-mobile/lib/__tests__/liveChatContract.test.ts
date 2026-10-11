import { describe, expect, it } from 'vitest';
import { normaliseLiveChatSession, parseLiveChatState } from '../liveChatContract';

describe('released and v2 live-chat contracts', () => {
  it.each([
    ['AI', 'AI_ACTIVE'],
    ['WAITING_AGENT', 'ESCALATION_PENDING'],
    ['WITH_AGENT', 'HUMAN_ACTIVE'],
    ['CLOSED', 'RESOLVED'],
  ] as const)('maps released %s status to %s', (legacy, expected) => {
    expect(parseLiveChatState(undefined, legacy)).toBe(expected);
  });

  it('prefers authoritative v2 state over the legacy projection', () => {
    expect(normaliseLiveChatSession({ status: 'WAITING_AGENT', state: 'RESOLVED', id: 1 }))
      .toMatchObject({ id: 1, status: 'RESOLVED', state: 'RESOLVED' });
  });

  it('fails unknown states closed to the AI-active display without throwing', () => {
    expect(parseLiveChatState('future-state')).toBe('AI_ACTIVE');
  });
});
