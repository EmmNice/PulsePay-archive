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
    for (const reason of ALL) {
      expect(sentenceFor(reason), reason).toMatch(/Nothing (is|more is) moving into/i);
    }
  });

  it('gives each reason its own sentence, so none is a generic shrug', () => {
    const sentences = ALL.map(sentenceFor);
    expect(new Set(sentences).size).toBe(ALL.length);
  });

  it('names PulsePay as the actor when PulsePay was the actor', () => {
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
    expect(unknown).not.toMatch(/was closed|target|end date|You stopped|We stopped/);
    expect(unknown).toMatch(/no longer running/);
  });

  it('never names a third party', () => {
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
    expect(sentence).toContain('every Thursday at 9:00 AM');
  });
});

describe('the vault screen renders the stopped state', () => {
  it('has a third branch, between "live schedule" and "never set up"', () => {
    expect(SCREEN_CODE).toContain(') : stoppedSchedule ? (');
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
    expect(SCREEN_CODE.match(/testID="button-autofund-start"/g)).toHaveLength(2);
    const stoppedBranch = SCREEN_CODE.slice(
      SCREEN_CODE.indexOf(') : stoppedSchedule ? ('),
      SCREEN_CODE.indexOf(') : (', SCREEN_CODE.indexOf(') : stoppedSchedule ? (')),
    );
    expect(stoppedBranch, 'the stopped branch was not located').not.toBe('');
    expect(stoppedBranch).not.toContain('button-autofund-resume');
    expect(stoppedBranch).not.toContain('button-autofund-cancel');
  });

  it('does not show the never-set-up copy over a schedule that ended', () => {
    const stoppedAt = SCREEN_CODE.indexOf(') : stoppedSchedule ? (');
    const emptyCopyAt = SCREEN_CODE.indexOf('Move a set amount into this vault on a schedule');
    expect(stoppedAt).toBeGreaterThan(-1);
    expect(emptyCopyAt).toBeGreaterThan(-1);
    expect(stoppedAt).toBeLessThan(emptyCopyAt);
  });
});
