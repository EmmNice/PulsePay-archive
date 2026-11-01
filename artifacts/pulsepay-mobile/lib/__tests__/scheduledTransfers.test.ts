import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  defaultRunTime,
  describeCadence,
  describeNextRun,
  FREQUENCY_OPTIONS,
  HOUR_OPTIONS,
  isInPast,
  MINUTE_OPTIONS,
  startDateProblem,
  startDateNote,
  parseTimestamp,
} from '../scheduledTransfers';

describe('schedule wording', () => {
  it('describes each frequency in plain words', () => {
    expect(describeCadence({ frequency: 'once', startDate: '2026-11-02', executionHour: 13 })).toBe('On 2 Nov 2026 at 1:00 PM');
    expect(describeCadence({ frequency: 'daily', startDate: '2026-11-02', executionHour: 9 })).toBe('Every day at 9:00 AM');
    expect(describeCadence({ frequency: 'weekly', startDate: '2026-11-02', executionHour: 18 })).toBe('Every Monday at 6:00 PM');
    expect(describeCadence({ frequency: 'monthly', startDate: '2026-11-25', executionHour: 9 })).toBe('Monthly on the 25th at 9:00 AM');
    expect(describeCadence({ frequency: 'monthly', startDate: '2026-11-01', executionHour: 9 })).toBe('Monthly on the 1st at 9:00 AM');
    expect(describeCadence({ frequency: 'yearly', startDate: '2026-12-24', executionHour: 7, executionMinute: 45 })).toBe('Every year on 24 Dec at 7:45 AM');
  });

  it('offers only repeating choices in the frequency dropdown, and every minute of the day', () => {
    expect(FREQUENCY_OPTIONS.map((o) => o.value)).toEqual(['daily', 'weekly', 'monthly', 'yearly']);
    expect(HOUR_OPTIONS).toHaveLength(24);
    expect(MINUTE_OPTIONS).toHaveLength(60);
  });

  it('picks 9:00 AM when no time is chosen, or the next hour for a payment later today', () => {
    // 10:20 Lagos on 28 Oct 2026 is 09:20 UTC.
    const now = Date.UTC(2026, 9, 28, 9, 20);
    expect(defaultRunTime('2026-10-29', now)).toEqual({ hour: 9, minute: 0 });
    expect(defaultRunTime('2026-10-28', now)).toEqual({ hour: 11, minute: 0 });
    expect(defaultRunTime('2026-10-28', Date.UTC(2026, 9, 28, 6, 0))).toEqual({ hour: 9, minute: 0 });
    expect(isInPast('2026-10-28', 10, 0, now)).toBe(true);
    expect(isInPast('2026-10-28', 11, 0, now)).toBe(false);
  });

  it('says why there is no next payment', () => {
    expect(describeNextRun({ status: 'paused', nextRunAt: '2026-11-02T08:00:00Z' })).toBe('Paused');
    expect(describeNextRun({ status: 'completed', nextRunAt: null })).toBe('Finished');
  });

  it('allows the 29th to 31st and says a short month uses its last day', () => {
    expect(startDateProblem('monthly', '2026-11-30')).toBeNull();
    expect(startDateNote('monthly', '2026-10-31')).toMatch(/last day of the month/);
    expect(startDateNote('monthly', '2026-11-28')).toBeNull();
    expect(startDateNote('yearly', '2028-02-29')).toMatch(/28 February/);
  });

  it('reads the timestamp Postgres prints, which Android cannot parse on its own', () => {
    const s = { status: 'active' as const, nextRunAt: '2026-10-29 12:00:00+00' };
    expect(describeNextRun(s)).toBe('Next: Thu, 29 Oct · 1:00 PM');
    expect(describeNextRun({ status: 'active', nextRunAt: '2026-10-29T12:00:00.000Z' })).toBe('Next: Thu, 29 Oct · 1:00 PM');
    expect(parseTimestamp('nonsense')).toBeNull();
  });
});

describe('Send Money offers scheduling where Kuda does', () => {
  const send = readFileSync(join(__dirname, '..', '..', 'app', '(tabs)', 'transfer.tsx'), 'utf8');
  it('has Add Money where Schedule was; Schedule is on Services', () => {
    expect(send).toContain("short: 'Add Money'");
    expect(send).toContain("route: '/add-money'");
    expect(send).not.toContain("route: '/scheduled-transfers'");
  });

  it('asks for the PIN once, when the schedule is created', () => {
    const create = readFileSync(join(__dirname, '..', '..', 'app', 'schedule-transfer.tsx'), 'utf8');
    expect(create).toContain('<PinSheet');
    expect(create).toContain("api.post('/api/scheduled-transfers'");
    expect(create).toMatch(/\bpin,\n/);
  });
});
