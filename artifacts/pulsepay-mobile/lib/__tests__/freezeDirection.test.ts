/**
 * The freeze control has to mean one thing.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported: "I freeze my card and try to unfreeze its not working and even to freeze again not still
 * working."
 *
 * The server side of it is fixed elsewhere (Swerv's "card is already unfrozen" was being read as a
 * failure, leaving the card in `unfreeze_pending` for hours). This file covers the client half, which
 * turned a stuck card into a screen that contradicted itself:
 *
 *   - the card face showed `stateLabel` → "FROZEN BY YOU", because `cardStateOf` reports BOTH
 *     `freeze_pending` and `unfreeze_pending` as FROZEN_BY_CUSTOMER;
 *   - the settings row was labelled from `card.status === 'frozen'`, which is FALSE for either
 *     pending status, so it read "Freeze Card · Temporarily block all transactions";
 *   - `toggleFreeze` chose its direction from `card.status === 'active'`, also false, so tapping the
 *     row labelled "Freeze Card" POSTed /unfreeze;
 *   - and the detail view hid both buttons entirely while transitioning, so there was nothing to
 *     press at all.
 *
 * These are source assertions because an Expo screen cannot be mounted in this suite. They pin the
 * one rule that removes the whole class: every label, and the request itself, come from the same
 * signal.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const screen = readFileSync(join(__dirname, '..', '..', 'app', 'card-detail.tsx'), 'utf8');
/** Comments stripped: they quote the old broken expressions by design. */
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
    /*
     * Writing only `status` left the pill reading FROZEN BY YOU — it renders `stateLabel` — over a
     * card the rest of the screen now treated as active. A second tap then computed the opposite
     * direction and re-froze the card the customer was trying to release.
     */
    const at = code.indexOf('queryClient.setQueryData<Card[]>');
    const body = code.slice(at, at + 700);
    expect(body).toContain('state:');
    expect(body).toContain('stateLabel:');
  });
});

describe('a card mid-transition is not a dead end', () => {
  it('still offers a control', () => {
    // `cardTransitioning ? null : …` removed both buttons from a card the same screen labelled
    // "Frozen by you" — for as long as the issuer retry backoff lasted, which grows into hours.
    expect(code).not.toMatch(/\{cardTransitioning \? null :/);
    expect(code).toContain("'Retry unfreeze'");
    expect(code).toContain("'Retry freeze'");
  });

  it('says something is still in progress', () => {
    /*
     * This asserted "Waiting on your card issuer". The hint still has to tell the customer that the
     * previous tap has not finished — that is the property, and a card offering "Retry freeze" with
     * no explanation is the dead end this describe block exists to prevent.
     *
     * What changed is whose problem it sounds like. Naming the supplier we are blocked on was part of
     * the reported "don't make us look like third party" — a tier-one bank says "still being applied",
     * not "waiting on our vendor". `firstPersonBankVoice.test.ts` now bans the construction outright.
     */
    expect(code).toContain('Still being applied');
    expect(code, 'the hint must still invite the retry it sits on').toMatch(/tap to try again/);
  });

  it('leaves a terminating card alone', () => {
    // Termination is final and re-issuing it is not a retry a customer should be offered.
    expect(code).toMatch(/disabled=\{card\.status === 'termination_pending' \|\| card\.status === 'pending'\}/);
  });
});

/**
 * ── THE HALF-STATE IS WAITED OUT, NOT EXPLAINED ────────────────────────────────
 *
 * These assertions used to pin a four-paragraph modal that described the freeze's two halves. It
 * was factually correct, and it was reported as unacceptable copy twice — the second time as
 * "that long talk … make card section very smooth and professional like tier 1 bank".
 *
 * The modal was the wrong answer to a real problem. A cardholder does not need to know that
 * PulsePay blocks locally before the network applies the freeze; they need the card to become
 * Frozen. So the screen now WAITS a few seconds for confirmation and shows the settled state, and
 * on the rare occasion it has not settled it says nothing at all — the badge reads "Freezing…",
 * which is the server's own honest label, and the reconciler finishes the job.
 *
 * What must remain true, and is asserted below: no success modal, no supplier named, and no
 * pretending the card is Frozen before it is.
 */
describe('an unconfirmed action is waited out rather than narrated', () => {
  it('polls for confirmation instead of reporting the half-state', () => {
    expect(code).toMatch(/const settled = await waitForFreezeToSettle\(freezing\)/);
    expect(code).toMatch(/const waitForFreezeToSettle = async \(freezing: boolean\): Promise<boolean>/);
  });

  it('re-reads the SERVER status each pass, not the optimistic value it wrote', () => {
    /*
     * The optimistic write happens before the request. A poll that trusted it would return
     * "settled" immediately and defeat its own purpose.
     */
    const poll = code.slice(code.indexOf('const waitForFreezeToSettle'));
    const body = poll.slice(0, poll.indexOf('const toggleAlerts'));
    expect(body).toMatch(/queryClient\.getQueryData<Card\[\]>\(\['cards'\]\)/);
    expect(body).toMatch(/await refreshCard\(\)/);
  });

  it('treats running out of patience as "not settled", never as failure', () => {
    const poll = code.slice(code.indexOf('const waitForFreezeToSettle'));
    const body = poll.slice(0, poll.indexOf('const toggleAlerts'));
    // Falls out of the loop with `false` — no throw, no dialog, no rollback.
    expect(body).toMatch(/return false;\s*\};/);
    expect(body).not.toMatch(/setDialog/);
  });

  it('shows NO dialog when the action settles, in either direction', () => {
    /*
     * A confirmation modal over a screen that already shows the new state is a tap spent
     * dismissing something the customer can see.
     */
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
    /*
     * The optimistic label is the TRANSITION, matching what the server will send back. Painting
     * "Frozen" on tap asserted an outcome nobody had confirmed, and then flickered when the
     * server corrected it.
     */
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
    /*
     * A refusal is not a half-state: the card did not change and the customer must be told. Only
     * the success and in-between modals were removed.
     */
    expect(code).toMatch(/title: freezing \? 'Card is NOT frozen' : 'Card is still frozen'/);
    expect(code).toMatch(/Your card was not changed/);
  });

  /**
   * ── THE HONESTY MOVED FROM THE PROSE INTO THE STATE ──────────────────────────
   *
   * The retired modal said "a payment could still go through" and offered deletion as the certain
   * option. Removing the modal must not remove the truth it carried, so these two assertions
   * check that the same protection is now structural instead of written down.
   *
   * That is a better place for it. Prose warns whoever reads it; a state that keeps the card
   * unusable and a label that refuses to say "Frozen" protect the customer who dismissed the
   * modal without reading — which is most of them.
   */
  it('never presents a pending card as settled — the label comes from the server', () => {
    /*
     * `stateLabel` is rendered as given. The server maps `freeze_pending` to "Freezing…" (see
     * cards/status.ts) precisely so this screen cannot claim an issuer-side outcome, and the
     * mobile side must not substitute its own word for it.
     */
    expect(code).toMatch(/stateLabel/);
    expect(code).not.toMatch(/stateLabel: freezing \? 'Frozen'/);
    expect(code).not.toMatch(/status: optimistic/);
  });

  it('still offers the action that cannot half-apply, as a real control rather than a sentence', () => {
    /*
     * Deletion was the old copy's "if you need it stopped for certain". It is still there — as a
     * button in card settings, which is where an irreversible action belongs, instead of being
     * suggested inside a dialog about a delay of unknown length.
     */
    expect(code).toMatch(/termination_pending/);
    expect(code).toMatch(/Delete|Terminate/i);
  });
});
