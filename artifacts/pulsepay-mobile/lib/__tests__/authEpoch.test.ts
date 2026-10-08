import { describe, expect, it } from 'vitest';
import {
  authCommitIsCurrent,
  authEpoch,
  beginAuthTransition,
  commitAuthPrincipal,
  currentAuthPrincipal,
} from '../authEpoch';

describe('account identity epoch', () => {
  it('rejects account A work after switching to account B', () => {
    const a = beginAuthTransition();
    expect(commitAuthPrincipal(a, 'A')).toBe(true);
    const b = beginAuthTransition();
    expect(commitAuthPrincipal(b, 'B')).toBe(true);
    expect(authCommitIsCurrent(a, 'A')).toBe(false);
    expect(currentAuthPrincipal()).toBe('B');
  });

  it('supports A to B to A without accepting either stale generation', () => {
    const firstA = beginAuthTransition();
    commitAuthPrincipal(firstA, 'A');
    const b = beginAuthTransition();
    commitAuthPrincipal(b, 'B');
    const secondA = beginAuthTransition();
    expect(commitAuthPrincipal(secondA, 'A')).toBe(true);
    expect(authCommitIsCurrent(firstA)).toBe(false);
    expect(authCommitIsCurrent(b)).toBe(false);
    expect(authCommitIsCurrent(secondA, 'A')).toBe(true);
    expect(authEpoch()).toBe(secondA);
  });

  it('invalidates all old work immediately when logout starts', () => {
    const a = beginAuthTransition();
    commitAuthPrincipal(a, 'A');
    beginAuthTransition(null);
    expect(authCommitIsCurrent(a, 'A')).toBe(false);
    expect(currentAuthPrincipal()).toBeNull();
  });
});
