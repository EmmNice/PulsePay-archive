import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const screen = readFileSync(join(__dirname, '..', '..', 'app', 'card-detail.tsx'), 'utf8');
const code = screen.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

describe('one signal for the direction and the labels', () => {
  it('the request direction comes from isFrozen, not the raw status', () => {
    expect(code).toContain('const freezing = !isFrozen;');
    expect(code).not.toContain("const freezing = card.status === 'active'");
  });

  it('the settings row is labelled from the same signal', () => {
    expect(code).toMatch(/label=\{isFrozen \? 'Unfreeze Card' : 'Freeze Card'\}/);
    expect(code).not.toMatch(/label=\{card\.status === 'frozen' \? 'Unfreeze Card'/);
  });

  it('the optimistic update moves state and label together, not just status', () => {
    const at = code.indexOf('queryClient.setQueryData<Card[]>');
    const body = code.slice(at, at + 700);
    expect(body).toContain('state:');
    expect(body).toContain('stateLabel:');
  });
});

describe('a card mid-transition is not a dead end', () => {
  it('still offers a control', () => {
    expect(code).not.toMatch(/\{cardTransitioning \? null :/);
    expect(code).toContain("'Retry unfreeze'");
    expect(code).toContain("'Retry freeze'");
  });

  it('says something is still in progress', () => {
    expect(code).toContain('Still being applied');
    expect(code, 'the hint must still invite the retry it sits on').toMatch(/tap to try again/);
  });

  it('leaves a terminating card alone', () => {
    expect(code).toMatch(/disabled=\{card\.status === 'termination_pending' \|\| card\.status === 'pending'\}/);
  });
});

describe('an unconfirmed action is waited out rather than narrated', () => {
  it('polls for confirmation instead of reporting the half-state', () => {
    expect(code).toMatch(/const settled = await waitForFreezeToSettle\(freezing\)/);
    expect(code).toMatch(/const waitForFreezeToSettle = async \(freezing: boolean\): Promise<boolean>/);
  });

  it('re-reads the SERVER status each pass, not the optimistic value it wrote', () => {
    const poll = code.slice(code.indexOf('const waitForFreezeToSettle'));
    const body = poll.slice(0, poll.indexOf('const toggleAlerts'));
    expect(body).toMatch(/queryClient\.getQueryData<Card\[\]>\(\['cards'\]\)/);
    expect(body).toMatch(/await refreshCard\(\)/);
  });

  it('treats running out of patience as "not settled", never as failure', () => {
    const poll = code.slice(code.indexOf('const waitForFreezeToSettle'));
    const body = poll.slice(0, poll.indexOf('const toggleAlerts'));
    expect(body).toMatch(/return false;\s*\};/);
    expect(body).not.toMatch(/setDialog/);
  });

  it('shows NO dialog when the action settles, in either direction', () => {
    const handler = code.slice(code.indexOf('const settled = await waitForFreezeToSettle'));
    const afterSettle = handler.slice(0, handler.indexOf('} catch'));
    expect(afterSettle).not.toMatch(/setDialog/);
    expect(afterSettle).toMatch(/setMode\('detail'\)/);
  });

  it('shows NO dialog when it has not settled either', () => {
    const handler = code.slice(code.indexOf('const settled = await waitForFreezeToSettle'));
    const notSettled = handler.slice(0, handler.indexOf('void Haptics'));
    expect(notSettled).toMatch(/if \(!settled\)/);
    expect(notSettled).not.toMatch(/setDialog/);
  });

  it('never claims Frozen before the network has applied it', () => {
    expect(code).toMatch(/stateLabel: freezing \? 'Freezing…' : 'Unfreezing…'/);
    expect(code).not.toMatch(/stateLabel: freezing \? 'Frozen by you'/);
  });

  it('carries none of the retired modal copy', () => {
    for (const gone of [
      'Blocked in PulsePay',
      'Unblocked in PulsePay',
      'card provider',
      'their side',
      'chargeable',
      'treat the card as',
      'card network',
      'delete it instead',
    ]) {
      expect(code, `retired copy is back: ${gone}`).not.toContain(gone);
    }
  });

  it('still keeps the ERROR dialog, which is a different thing entirely', () => {
    expect(code).toMatch(/title: freezing \? 'Card is NOT frozen' : 'Card is still frozen'/);
    expect(code).toMatch(/Your card was not changed/);
  });

  it('never presents a pending card as settled — the label comes from the server', () => {
    expect(code).toMatch(/stateLabel/);
    expect(code).not.toMatch(/stateLabel: freezing \? 'Frozen'/);
    expect(code).not.toMatch(/status: optimistic/);
  });

  it('still offers the action that cannot half-apply, as a real control rather than a sentence', () => {
    expect(code).toMatch(/termination_pending/);
    expect(code).toMatch(/Delete|Terminate/i);
  });
});
