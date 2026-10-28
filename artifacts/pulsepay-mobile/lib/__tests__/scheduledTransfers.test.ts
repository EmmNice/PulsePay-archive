import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeCadence, describeNextRun, startDateProblem } from '../scheduledTransfers';

describe('schedule wording', () => {
  it('describes each frequency in plain words', () => {
    expect(describeCadence({ frequency: 'once', startDate: '2026-11-02', executionHour: 13 })).toBe('On 2 Nov 2026 at 1:00 PM');
    expect(describeCadence({ frequency: 'daily', startDate: '2026-11-02', executionHour: 9 })).toBe('Every day at 9:00 AM');
    expect(describeCadence({ frequency: 'weekly', startDate: '2026-11-02', executionHour: 18 })).toBe('Every Monday at 6:00 PM');
    expect(describeCadence({ frequency: 'monthly', startDate: '2026-11-25', executionHour: 9 })).toBe('Monthly on the 25th at 9:00 AM');
    expect(describeCadence({ frequency: 'monthly', startDate: '2026-11-01', executionHour: 9 })).toBe('Monthly on the 1st at 9:00 AM');
  });

  it('says why there is no next payment', () => {
    expect(describeNextRun({ status: 'paused', nextRunAt: '2026-11-02T08:00:00Z' })).toBe('Paused');
    expect(describeNextRun({ status: 'completed', nextRunAt: null })).toBe('Finished');
  });

  it('only allows monthly start days that exist in every month', () => {
    expect(startDateProblem('monthly', '2026-11-29')).toMatch(/day 1 to 28/);
    expect(startDateProblem('monthly', '2026-11-28')).toBeNull();
    expect(startDateProblem('weekly', '2026-11-30')).toBeNull();
  });
});

describe('Send Money offers scheduling where Kuda does', () => {
  const send = readFileSync(join(__dirname, '..', '..', 'app', '(tabs)', 'transfer.tsx'), 'utf8');
  it('has a Schedule tile in place of Add Money', () => {
    expect(send).toContain("route: '/scheduled-transfers'");
    expect(send).toContain("short: 'Schedule'");
    expect(send).not.toContain("short: 'Add Money'");
  });

  it('asks for the PIN once, when the schedule is created', () => {
    const create = readFileSync(join(__dirname, '..', '..', 'app', 'schedule-transfer.tsx'), 'utf8');
    expect(create).toContain('<PinSheet');
    expect(create).toContain("api.post('/api/scheduled-transfers'");
    expect(create).toMatch(/\bpin,\n/);
  });
});
