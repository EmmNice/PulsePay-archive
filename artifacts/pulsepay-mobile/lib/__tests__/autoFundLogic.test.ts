import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  cadenceSentence,
  checkDraft,
  draftFromSchedule,
  draftToBody,
  emptyDraft,
  occurrenceSentence,
  occurrenceTone,
  ordinal,
  scheduleSentence,
  timeLabel,
  toAutoFundOccurrences,
  toAutoFundSchedule,
  toDateInput,
  WEEKDAYS,
  type AutoFundDraft,
  type RawAutoFundSchedule,
} from '../autoFundLogic';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const money = (n: number) => `₦${n.toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;

const RAW: RawAutoFundSchedule = {
  id: 7,
  vaultId: 3,
  amountKobo: 500_000,
  frequency: 'weekly',
  executionDay: 4,
  executionHour: 9,
  executionMinute: 0,
  startDate: '2026-01-01T08:00:00.000Z',
  endDate: null,
  status: 'active',
  nextRunAt: '2026-01-08T08:00:00.000Z',
  lastRunAt: null,
  cancelledReason: null,
};

describe('the amount is converted once, at the boundary', () => {
  it('reads kobo as naira', () => {
    expect(toAutoFundSchedule(RAW)?.amount).toBe(5000);
    expect(toAutoFundSchedule({ ...RAW, amountKobo: 137_42 })?.amount).toBe(137.42);
    expect(toAutoFundSchedule({ ...RAW, amountKobo: 1 })?.amount).toBe(0.01);
  });

  it('never hands a screen an Invalid Date to render', () => {
    const s = toAutoFundSchedule({ ...RAW, nextRunAt: 'not-a-date', endDate: 'also-bad' });
    expect(s?.nextRunAt).toBeNull();
    expect(s?.endDate).toBeNull();
  });

  it('treats an unknown status as cancelled rather than assuming it is live', () => {
    expect(toAutoFundSchedule({ ...RAW, status: 'something_new' })?.status).toBe('cancelled');
  });

  it('survives a non-array occurrence payload', () => {
    expect(toAutoFundOccurrences(null)).toEqual([]);
    expect(toAutoFundOccurrences({ nope: true })).toEqual([]);
  });
});

describe('the sentence says exactly what will happen', () => {
  it('names the weekday, so a wrong one can be spotted', () => {
    expect(cadenceSentence('weekly', 4, 9)).toBe('Every Thursday at 9:00 AM');
    expect(cadenceSentence('weekly', 1, 18)).toBe('Every Monday at 6:00 PM');
  });

  it('names the day of the month with an ordinal', () => {
    expect(cadenceSentence('monthly', 1, 9)).toBe('The 1st of each month at 9:00 AM');
    expect(cadenceSentence('monthly', 22, 7)).toBe('The 22nd of each month at 7:00 AM');
    expect(cadenceSentence('monthly', 23, 0)).toBe('The 23rd of each month at 12:00 AM');
  });

  it('says nothing about a day when there is not one', () => {
    expect(cadenceSentence('daily', null, 6)).toBe('Every day at 6:00 AM');
  });

  it('gets the awkward ordinals right', () => {
    expect(ordinal(11)).toBe('11th');
    expect(ordinal(12)).toBe('12th');
    expect(ordinal(13)).toBe('13th');
    expect(ordinal(21)).toBe('21st');
    expect(ordinal(1)).toBe('1st');
  });

  it('reads midnight and noon as a person would', () => {
    expect(timeLabel(0)).toBe('12:00 AM');
    expect(timeLabel(12)).toBe('12:00 PM');
    expect(timeLabel(13)).toBe('1:00 PM');
    expect(timeLabel(23)).toBe('11:00 PM');
  });

  it('includes a minute only when there is one', () => {
    expect(timeLabel(9, 0)).toBe('9:00 AM');
    expect(timeLabel(9, 30)).toBe('9:30 AM');
    expect(timeLabel(9, 5)).toBe('9:05 AM');
  });

  it('puts the amount and the cadence in one line for the card', () => {
    const schedule = toAutoFundSchedule(RAW)!;
    expect(scheduleSentence(schedule, money)).toContain('Every Thursday at 9:00 AM');
    expect(scheduleSentence(schedule, money)).toContain('5,000');
  });

  it('uses Monday as 1, matching the server', () => {
    expect(WEEKDAYS[0]).toMatchObject({ value: 1, long: 'Monday' });
    expect(WEEKDAYS[6]).toMatchObject({ value: 7, long: 'Sunday' });
  });
});

describe('an occurrence explains itself', () => {
  const base = {
    id: 1,
    amount: 5000,
    scheduledFor: new Date('2026-01-08T08:00:00.000Z'),
    skipReason: null,
    walletBalance: null,
  };

  it('confirms a funded one', () => {
    const text = occurrenceSentence({ ...base, status: 'funded' }, money);
    expect(text).toContain('5,000');
    expect(text).toContain('moved into this vault');
  });

  it('names the balance on a shortfall, not just the amount', () => {
    const text = occurrenceSentence(
      { ...base, status: 'insufficient_funds', walletBalance: 300 },
      money,
    );
    expect(text).toContain('300');
    expect(text).toContain('Nothing was taken');
  });

  it('still says nothing was taken when the balance is unknown', () => {
    const text = occurrenceSentence({ ...base, status: 'insufficient_funds' }, money);
    expect(text).toContain('Nothing was taken');
    expect(text).not.toContain('null');
    expect(text).not.toContain('undefined');
  });

  it('gives every skip a cause', () => {
    for (const [reason, fragment] of [
      ['vault_cancelled', 'closed'],
      ['vault_completed', 'target'],
      ['past_end_date', 'end date'],
      ['schedule_inactive', 'paused'],
    ] as const) {
      expect(occurrenceSentence({ ...base, status: 'skipped', skipReason: reason }, money)).toContain(
        fragment,
      );
    }
  });

  it('does not dress a shortfall as a success', () => {
    expect(occurrenceTone({ ...base, status: 'funded' })).toBe('positive');
    expect(occurrenceTone({ ...base, status: 'insufficient_funds' })).toBe('warning');
    expect(occurrenceTone({ ...base, status: 'skipped' })).toBe('muted');
  });
});

describe('the draft is checked before a PIN is ever asked for', () => {
  const draft = (over: Partial<AutoFundDraft> = {}): AutoFundDraft => ({
    ...emptyDraft(),
    amount: '5000',
    ...over,
  });

  it('refuses a zero or unparseable amount', () => {
    expect(checkDraft(draft({ amount: '' }), 28).ok).toBe(false);
    expect(checkDraft(draft({ amount: '0' }), 28).ok).toBe(false);
    expect(checkDraft(draft({ amount: 'abc' }), 28).ok).toBe(false);
  });

  it('accepts kobo but not fractions of one', () => {
    expect(checkDraft(draft({ amount: '100.50' }), 28).ok).toBe(true);
    const tooPrecise = checkDraft(draft({ amount: '100.005' }), 28);
    expect(tooPrecise.ok).toBe(false);
    if (!tooPrecise.ok) expect(tooPrecise.message).toMatch(/kobo/i);
  });

  it('requires a day for weekly and monthly', () => {
    expect(checkDraft(draft({ frequency: 'weekly', executionDay: null }), 28).ok).toBe(false);
    expect(checkDraft(draft({ frequency: 'monthly', executionDay: null }), 28).ok).toBe(false);
    expect(checkDraft(draft({ frequency: 'daily', executionDay: null }), 28).ok).toBe(true);
  });

  it('takes the monthly cap from the SERVER, not from a constant here', () => {
    expect(checkDraft(draft({ frequency: 'monthly', executionDay: 20 }), 28).ok).toBe(true);
    expect(checkDraft(draft({ frequency: 'monthly', executionDay: 20 }), 15).ok).toBe(false);
  });

  it('explains the monthly cap instead of just stating it', () => {
    const rejected = checkDraft(draft({ frequency: 'monthly', executionDay: 31 }), 28);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.message).toMatch(/exists in every month/);
  });

  it('refuses an end date in the past but accepts today', () => {
    const today = toDateInput(new Date())!;
    expect(checkDraft(draft({ endDate: today }), 28).ok).toBe(true);
    expect(checkDraft(draft({ endDate: '2020-01-01' }), 28).ok).toBe(false);
    expect(checkDraft(draft({ endDate: 'not-a-date' }), 28).ok).toBe(false);
  });
});

describe('the payload matches the sentence', () => {
  it('sends no day for a daily schedule', () => {
    const body = draftToBody({ ...emptyDraft(), amount: '100', frequency: 'daily', executionDay: 3 }, 100);
    expect(body.executionDay).toBeNull();
  });

  it('sends the end date at the end of the chosen day', () => {
    const body = draftToBody({ ...emptyDraft(), amount: '100', endDate: '2027-03-05' }, 100);
    expect(body.endDate).toBe('2027-03-05T23:59:59.000Z');
  });

  it('round-trips a schedule through the form without losing anything', () => {
    const schedule = toAutoFundSchedule({ ...RAW, endDate: '2027-06-30T23:00:00.000Z' })!;
    const back = draftFromSchedule(schedule);
    expect(back.amount).toBe('5000.00');
    expect(back.frequency).toBe('weekly');
    expect(back.executionDay).toBe(4);
    expect(back.executionHour).toBe(9);
    expect(back.endDate).toBe('2027-06-30');
    const body = draftToBody(back, 5000);
    expect(body.frequency).toBe('weekly');
    expect(body.executionDay).toBe(4);
    expect(body.executionHour).toBe(9);
  });

  it('starts a new schedule somewhere valid', () => {
    const fresh = { ...emptyDraft(), amount: '1000' };
    expect(checkDraft(fresh, 28).ok).toBe(true);
  });
});

describe('the form fits on a phone, measured rather than assumed', () => {
  const FORM = read('components/VaultAutoFundForm.tsx');
  const styleNumber = (block: string, prop: string): number | null => {
    const at = FORM.indexOf(`${block}: {`);
    if (at === -1) return null;
    const body = FORM.slice(at, FORM.indexOf('}', at));
    const m = body.match(new RegExp(`${prop}:\\s*([\\d.]+)`));
    return m ? Number(m[1]) : null;
  };

  it('gives every chip a real touch target', () => {
    expect(styleNumber('chip', 'minHeight')).toBeGreaterThanOrEqual(40);
    expect(styleNumber('chip', 'minWidth')).toBeGreaterThanOrEqual(44);
  });

  it('picks the day and time from compact lists, not a 28-button grid and a sideways row of hours', () => {
    expect(FORM).not.toMatch(/<ScrollView\s+horizontal/);
    expect(FORM).toContain('label="Day of the month"');
    expect(FORM).toContain('label="Time"');
    expect(FORM).toContain('label: timeLabel(h)');
    expect(FORM).toContain('label: ordinal(d)');
  });

  it('keeps frequency as one segmented control and the week on one row', () => {
    expect(FORM).toContain('accessibilityRole="tablist"');
    expect(styleNumber('segmentItem', 'minHeight')).toBeGreaterThanOrEqual(40);
    expect(FORM).toContain('styles.weekRow');
  });

  it('keeps the day-of-month choices to the server-supplied count', () => {
    expect(FORM).toContain('Array.from({ length: maxMonthlyDay }');
    expect(FORM, 'the cap must not be hardcoded in the form').not.toMatch(/length: 28 \}/);
  });

  it('renders the day picker only for the frequency that needs one', () => {
    expect(FORM).toContain("{draft.frequency === 'weekly' ? (");
    expect(FORM).toContain("{draft.frequency === 'monthly' ? (");
  });
});
