import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canCancel,
  canPause,
  canResume,
  subscriptionStatusPresentation,
  type SubscriptionStatus,
} from '../subscriptionsLogic';

const MOBILE = join(__dirname, '..', '..');
const code = (p: string) =>
  readFileSync(join(MOBILE, p), 'utf8')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const sub = (status: SubscriptionStatus | null, isActive = true) =>
  ({ status, isActive }) as Parameters<typeof canPause>[0];

describe('which actions each state allows', () => {
  it('something billing can be paused, not resumed', () => {
    expect(canPause(sub('ACTIVE'))).toBe(true);
    expect(canResume(sub('ACTIVE'))).toBe(false);
  });

  it('a subscription mid-dunning can be paused', () => {
    expect(canPause(sub('PAST_DUE'))).toBe(true);
  });

  it('a PAUSED subscription can be resumed and NOT re-paused', () => {
    expect(canResume(sub('PAUSED', false))).toBe(true);
    expect(canPause(sub('PAUSED', false))).toBe(false);
  });

  it('an engine SUSPENSION is also resumable', () => {
    expect(canResume(sub('SUSPENDED', false))).toBe(true);
  });

  it('CANCELLED is terminal — this is the whole distinction', () => {
    expect(canResume(sub('CANCELLED', false))).toBe(false);
    expect(canPause(sub('CANCELLED', false))).toBe(false);
    expect(canCancel(sub('CANCELLED', false))).toBe(false);
  });

  it('no state is both pausable and resumable', () => {
    const states: SubscriptionStatus[] = ['ACTIVE', 'PAST_DUE', 'PAUSED', 'SUSPENDED', 'CANCELLED'];
    for (const s of states) {
      expect(canPause(sub(s)) && canResume(sub(s)), `${s} is both`).toBe(false);
    }
  });

  it('falls back to isActive for rows with no lifecycle column', () => {
    expect(canPause(sub(null, true))).toBe(true);
    expect(canPause(sub(null, false))).toBe(false);
  });
});

describe('how the state is presented', () => {
  it('shows a pause as muted, never as a failure', () => {
    expect(subscriptionStatusPresentation(sub('PAUSED', false))).toEqual({
      label: 'Paused',
      tone: 'muted',
    });
    expect(subscriptionStatusPresentation(sub('SUSPENDED', false)).tone).toBe('destructive');
  });

  it('distinguishes paused from cancelled in the badge', () => {
    expect(subscriptionStatusPresentation(sub('PAUSED', false)).label).not.toBe(
      subscriptionStatusPresentation(sub('CANCELLED', false)).label,
    );
  });
});

describe('the screen wires the toggle to PAUSE, not to cancel', () => {
  const screen = code('app/subscription-detail.tsx');

  it('has a pause mutation pointing at the pause endpoint', () => {
    expect(screen).toMatch(/\/api\/subscriptions\/\$\{subId\}\/pause/);
  });

  it('the switch OFF position pauses rather than opening the cancel dialogue', () => {
    expect(screen).toMatch(/if \(!next\) \{ if \(canPause\(sub\)\) pause\.mutate\(\); return; \}/);
    expect(screen, 'the toggle must not open the cancel dialogue').not.toMatch(
      /if \(!next\) \{ setShowCancel\(true\); return; \}/,
    );
  });

  it('keeps cancelling available as a separate, confirmed action', () => {
    expect(screen).toMatch(/title="Cancel Subscription"/);
    expect(screen).toMatch(/title="Cancel subscription"/);
    expect(screen, 'the old label must not come back').not.toMatch(/End subscription/);
    expect(screen).toMatch(/setShowCancel\(true\)/);
    expect(screen).toMatch(/api\.delete\(`\/api\/subscriptions\/\$\{subId\}`\)/);
  });

  it('does not tell a paused customer their subscription has ended', () => {
    expect(screen).toMatch(/!autoDebitOn && !canResume\(sub\)/);
  });
});
