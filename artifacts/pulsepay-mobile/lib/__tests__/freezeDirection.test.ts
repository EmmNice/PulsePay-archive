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

describe('an unconfirmed action is not reported as done', () => {
  it('reads the response instead of assuming success', () => {
    /*
     * The server answers 202 when it has recorded the intent but the issuer has not confirmed —
     * the card stays `*_pending`. `api.post` resolves on any ok response, so this landed as a silent
     * success: no dialog, and a refresh straight back into the state the customer had just tried to
     * leave. Tapping again did exactly the same thing.
     */
    expect(code).toMatch(/const result = await api\.post<Card & \{ syncStatus\?: string \}>/);
    expect(code).toContain("result?.status === 'freeze_pending'");
    expect(code).toContain("result?.status === 'unfreeze_pending'");
  });

  it('says so in the customer\'s terms, without claiming failure either', () => {
    // It is genuinely in between. Claiming it worked and claiming it failed are both wrong.
    expect(code).toContain("title: freezing ? 'Freezing your card' : 'Unfreezing your card'");
    expect(code).toMatch(/not confirmed yet/);
  });
});
