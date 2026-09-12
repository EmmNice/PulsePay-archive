/**
 * Pausing a subscription must not destroy it.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The bug
 *
 * The subscription detail screen offers an on/off switch for auto-debit. Its OFF position called
 * **cancel**, because the server had no pause — and `canResume` accepted only `SUSPENDED`, so a
 * cancelled row could never be switched back on.
 *
 * The result: a customer who meant "skip this month" ended the subscription permanently, and the
 * only way back was to create a new one and pay a fresh first cycle. A control that looks like a
 * reversible toggle was performing an irreversible delete.
 *
 * The screen's own comment defended this — "there is no separate pause on the server, and
 * inventing one in the UI would mean a toggle that claims a state the backend does not have."
 * That reasoning was sound; the conclusion was still wrong for the customer, and the right fix was
 * to add the state rather than to keep the misleading control.
 *
 * These assertions are about the DISTINCTION: pause and cancel must stay different actions with
 * different reversibility, on both sides of the wire.
 */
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
    /*
     * Arguably the most useful moment for the control to work: PAST_DUE means we are actively
     * retrying a charge the customer could not cover, and "stop asking" is a reasonable answer.
     */
    expect(canPause(sub('PAST_DUE'))).toBe(true);
  });

  it('a PAUSED subscription can be resumed and NOT re-paused', () => {
    expect(canResume(sub('PAUSED', false))).toBe(true);
    expect(canPause(sub('PAUSED', false))).toBe(false);
  });

  it('an engine SUSPENSION is also resumable', () => {
    // Different cause, same recovery: both are intact subscriptions with billing halted.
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
    /*
     * PAUSED and SUSPENDED both stop billing and differ in who decided. Showing the customer's own
     * choice in alarm-red is how somebody concludes their action broke something.
     */
    expect(subscriptionStatusPresentation(sub('PAUSED', false))).toEqual({
      label: 'Paused',
      tone: 'muted',
    });
    expect(subscriptionStatusPresentation(sub('SUSPENDED', false)).tone).toBe('destructive');
  });

  it('distinguishes paused from cancelled in the badge', () => {
    // They are different states with different recoveries, so they must not read the same.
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
    /*
     * The exact regression. It used to be `if (!next) { setShowCancel(true); return; }` — the off
     * position opened a confirm-and-delete flow.
     */
    expect(screen).toMatch(/if \(!next\) \{ if \(canPause\(sub\)\) pause\.mutate\(\); return; \}/);
    expect(screen, 'the toggle must not open the cancel dialogue').not.toMatch(
      /if \(!next\) \{ setShowCancel\(true\); return; \}/,
    );
  });

  it('keeps cancelling available as a separate, confirmed action', () => {
    /*
     * Pause replacing cancel must not remove the ability to end a subscription for good — it is
     * the only action that withdraws the mandate.
     *
     * ── The label changed, and this assertion changed with it ──────────────────
     *
     * It pinned "End subscription", which is what the button said while the confirm dialogue it
     * opens says "Cancel subscription" — two names for one action, the second appearing only after
     * the customer had already decided to press it. The button is now "Cancel Subscription".
     *
     * Asserted as the pair rather than as one string, because that is the actual property: the
     * control and the dialogue it opens have to agree. Pinning either one alone is how they came to
     * disagree in the first place.
     */
    expect(screen).toMatch(/title="Cancel Subscription"/);
    expect(screen).toMatch(/title="Cancel subscription"/);
    expect(screen, 'the old label must not come back').not.toMatch(/End subscription/);
    expect(screen).toMatch(/setShowCancel\(true\)/);
    expect(screen).toMatch(/api\.delete\(`\/api\/subscriptions\/\$\{subId\}`\)/);
  });

  it('does not tell a paused customer their subscription has ended', () => {
    /*
     * That copy is gated on `!canResume(sub)`, which is now false for a pause. Sending somebody who
     * merely paused to "create a new one" would have them pay a first cycle they do not owe.
     */
    expect(screen).toMatch(/!autoDebitOn && !canResume\(sub\)/);
  });
});
