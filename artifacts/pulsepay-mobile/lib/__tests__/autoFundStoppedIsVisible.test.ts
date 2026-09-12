/**
 * A schedule that ENDED must not be shown as a schedule that never existed.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported: *"my vault auto save cancelled"* — and then, on looking at the screen, the Vault detail
 * page offered *"Move a set amount into this vault on a schedule, so you do not have to remember."*
 * That is the never-set-up invitation. It was being shown to a customer whose standing instruction
 * this platform had ended by itself.
 *
 * ## Why it was a server bug that looked like a client bug
 *
 * `GET /api/vault/:id/auto-fund` filtered cancelled rows out of its read — `status <> 'cancelled'` —
 * so the response carried `schedule: null` and nothing else. The client was rendering the only thing
 * it had been given. There was no way for it to tell "you have never had one here" from "we stopped
 * the one you had", because the two are the identical payload.
 *
 * ## Why this is not cosmetic
 *
 * Two of the four cancellation reasons are OURS. `vault_cancelled` and `vault_completed` are written
 * by the platform inside another transaction — closing a vault stops its funding as a side effect,
 * which is exactly what happened here. And `cancelled` is TERMINAL: there is no resume, so this was
 * not a transient inconsistency the next poll would correct. The schedule was gone from the screen
 * permanently and the customer's memory was the only remaining record that it had ever run.
 *
 * It is also money. The point of the schedule was a recurring debit; a customer who believes one is
 * still running is budgeting around transfers that stopped weeks ago.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  stoppedCadenceSentence,
  stoppedReasonSentence,
  toStoppedAutoFund,
  type RawStoppedAutoFund,
  type AutoFundStopReason,
} from '../autoFundLogic';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const money = (n: number) => `₦${n.toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;

/** Comments quote the copy they replaced, so negative assertions must ignore them. */
const codeOnly = (source: string): string =>
  source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

const SCREEN = read('app/vault-detail.tsx');
const SCREEN_CODE = codeOnly(SCREEN);

const RAW_STOPPED: RawStoppedAutoFund = {
  amountKobo: 500_000,
  frequency: 'weekly',
  executionDay: 4,
  executionHour: 9,
  executionMinute: 0,
  cancelledReason: 'vault_cancelled',
  stoppedAt: '2026-09-03T08:15:00.000Z',
};

describe('toStoppedAutoFund', () => {
  it('converts kobo to naira once, at the boundary', () => {
    // The same rule as the live schedule: no screen divides by 100 for itself.
    expect(toStoppedAutoFund(RAW_STOPPED)?.amount).toBe(5000);
  });

  it('is null for an absent stopped schedule, which is the common case', () => {
    expect(toStoppedAutoFund(null)).toBeNull();
    expect(toStoppedAutoFund(undefined)).toBeNull();
  });

  it('parses the reason and the instant', () => {
    const stopped = toStoppedAutoFund(RAW_STOPPED)!;
    expect(stopped.reason).toBe('vault_cancelled');
    expect(stopped.stoppedAt?.toISOString()).toBe('2026-09-03T08:15:00.000Z');
  });

  it('survives a missing instant rather than rendering an Invalid Date', () => {
    const stopped = toStoppedAutoFund({ ...RAW_STOPPED, stoppedAt: null })!;
    expect(stopped.stoppedAt).toBeNull();
  });

  it('maps an unrecognised reason to `unknown`, never to one of the four real ones', () => {
    /*
     * The four reasons produce four different sentences, two of which name PulsePay as the actor. A
     * reason this build does not know must not be dressed up as one of them — a future server-side
     * reason silently rendering as "You stopped this" would tell the customer they did something
     * they did not do.
     */
    for (const reason of ['retired_by_ops', '', 'CANCELLED', null]) {
      expect(
        toStoppedAutoFund({ ...RAW_STOPPED, cancelledReason: reason })?.reason,
        String(reason),
      ).toBe('unknown');
    }
  });
});

describe('stoppedReasonSentence', () => {
  const sentenceFor = (reason: AutoFundStopReason) =>
    stoppedReasonSentence({
      amount: 5000,
      frequency: 'weekly',
      executionDay: 4,
      executionHour: 9,
      executionMinute: 0,
      reason,
      stoppedAt: null,
    });

  const ALL: AutoFundStopReason[] = [
    'vault_cancelled',
    'vault_completed',
    'past_end_date',
    'customer',
    'unknown',
  ];

  it('says nothing is moving, in every single branch', () => {
    /*
     * The question behind the complaint. A customer who cannot tell "stopped" from "still running" is
     * budgeting around debits that ended, so every branch has to answer it — including the one for a
     * reason we do not recognise, which is precisely the branch a future edit would forget.
     */
    for (const reason of ALL) {
      expect(sentenceFor(reason), reason).toMatch(/Nothing (is|more is) moving into/i);
    }
  });

  it('gives each reason its own sentence, so none is a generic shrug', () => {
    const sentences = ALL.map(sentenceFor);
    expect(new Set(sentences).size).toBe(ALL.length);
  });

  it('names PulsePay as the actor when PulsePay was the actor', () => {
    /*
     * `vault_cancelled` and `vault_completed` are the platform's decisions, taken inside another
     * transaction. First person, because naming the actor is the difference between an explanation
     * and a shrug — and because this is the case the customer reported.
     */
    expect(sentenceFor('vault_cancelled')).toMatch(/^We stopped this/);
    expect(sentenceFor('vault_completed')).toMatch(/^We stopped this/);
  });

  it('does not claim to have stopped what the customer stopped themselves', () => {
    expect(sentenceFor('customer')).toMatch(/^You stopped this/);
    expect(sentenceFor('customer')).not.toMatch(/We stopped/);
    expect(sentenceFor('past_end_date')).not.toMatch(/We stopped/);
  });

  it('invents no cause for a reason it does not recognise', () => {
    const unknown = sentenceFor('unknown');
    /*
     * Checked against the CAUSES the four real sentences name, not against the word "vault" — the
     * unknown branch still has to say that nothing is moving into the vault, which is the fact that
     * matters. What it must not do is pick one of the four explanations.
     */
    expect(unknown).not.toMatch(/was closed|target|end date|You stopped|We stopped/);
    expect(unknown).toMatch(/no longer running/);
  });

  it('never names a third party', () => {
    // The standing correction: PulsePay speaks as the institution, in customer copy.
    for (const reason of ALL) {
      expect(sentenceFor(reason), reason).not.toMatch(/swerv|9psb|provider|partner|third.party/i);
    }
  });
});

describe('stoppedCadenceSentence', () => {
  it('is past tense, so it cannot be read as a debit still coming', () => {
    const stopped = toStoppedAutoFund(RAW_STOPPED)!;
    const sentence = stoppedCadenceSentence(stopped, money);
    expect(sentence).toMatch(/^Was moving/);
    expect(sentence).toContain(money(5000));
    // The cadence itself, so the customer can recognise the schedule they lost.
    expect(sentence).toContain('every Thursday at 9:00 AM');
  });
});

describe('the vault screen renders the stopped state', () => {
  it('has a third branch, between "live schedule" and "never set up"', () => {
    /*
     * The shape of the fix. `schedule === null` used to have exactly one rendering, and that
     * rendering was the invitation to create one. A stopped schedule now takes its own branch ahead
     * of it.
     */
    expect(SCREEN_CODE).toContain(') : stoppedSchedule ? (');
    // Live controls reflow instead of clipping when the viewport or accessibility text is large.
    expect(SCREEN_CODE).toContain('useWindowDimensions');
    expect(SCREEN_CODE).toContain('fontScale >= 1.2');
    expect(SCREEN_CODE).toContain('styles.autoFundActionsStacked');
    expect(SCREEN_CODE).toContain('adaptiveHeight');
  });

  it('reads `stoppedSchedule` off the response and converts it', () => {
    expect(SCREEN_CODE).toContain('toStoppedAutoFund(res?.stoppedSchedule ?? null)');
  });

  it('shows a "Stopped" status pill where there was no pill at all', () => {
    expect(SCREEN_CODE).toContain('>Stopped<');
  });

  it('states the reason and the date', () => {
    expect(SCREEN_CODE).toContain('stoppedReasonSentence(stoppedSchedule)');
    expect(SCREEN_CODE).toContain('stoppedSchedule.stoppedAt');
  });

  it('still offers the only action a terminal schedule allows', () => {
    /*
     * Set-up, and nothing else. `cancelled` is terminal: the pause, resume and edit routes all refuse
     * it, so a "Turn on" button in this branch could only ever return a 409. Two occurrences of the
     * button now — the stopped branch and the never-set-up branch — under the same label, because it
     * does the same thing.
     */
    expect(SCREEN_CODE.match(/testID="button-autofund-start"/g)).toHaveLength(2);
    const stoppedBranch = SCREEN_CODE.slice(
      SCREEN_CODE.indexOf(') : stoppedSchedule ? ('),
      /* Searched FROM the stopped branch: `) : (` also appears earlier in this file. */
      SCREEN_CODE.indexOf(') : (', SCREEN_CODE.indexOf(') : stoppedSchedule ? (')),
    );
    expect(stoppedBranch, 'the stopped branch was not located').not.toBe('');
    expect(stoppedBranch).not.toContain('button-autofund-resume');
    expect(stoppedBranch).not.toContain('button-autofund-cancel');
  });

  it('does not show the never-set-up copy over a schedule that ended', () => {
    /*
     * The reported symptom, pinned as an ordering fact: the stopped branch has to come BEFORE the
     * empty state, or a cancelled schedule falls through to it again.
     */
    const stoppedAt = SCREEN_CODE.indexOf(') : stoppedSchedule ? (');
    const emptyCopyAt = SCREEN_CODE.indexOf('Move a set amount into this vault on a schedule');
    expect(stoppedAt).toBeGreaterThan(-1);
    expect(emptyCopyAt).toBeGreaterThan(-1);
    expect(stoppedAt).toBeLessThan(emptyCopyAt);
  });
});
