import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

import {
  __resetServerClockForTests,
  noteServerDate,
  offsetFromServerDate,
  readServerDate,
  serverClockOffsetMs,
  serverNow,
} from '../serverClock';

const LOCAL_NOW = Date.UTC(2026, 8, 22, 11, 0, 0);
const asHeader = (ms: number) => new Date(ms).toUTCString();

describe('deciding what a Date header tells us', () => {
  it('reads a clock that is behind as a positive offset', () => {
    const twentyMinutes = 20 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW + twentyMinutes), LOCAL_NOW)).toBe(twentyMinutes);
  });

  it('reads a clock that is ahead as a negative offset', () => {
    const anHour = 60 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW - anHour), LOCAL_NOW)).toBe(-anHour);
  });

  it('ignores sub-second differences, which are network delay and not a wrong clock', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    expect(readServerDate(iso(LOCAL_NOW + 400), LOCAL_NOW)).toEqual({ kind: 'in-sync' });
    expect(readServerDate(iso(LOCAL_NOW - 999), LOCAL_NOW)).toEqual({ kind: 'in-sync' });
    expect(offsetFromServerDate(iso(LOCAL_NOW + 400), LOCAL_NOW)).toBeNull();
  });

  it('separates "no information" from "the clocks agree"', () => {
    expect(readServerDate(null, LOCAL_NOW)).toEqual({ kind: 'unknown' });
    expect(readServerDate('not a date', LOCAL_NOW)).toEqual({ kind: 'unknown' });
    expect(readServerDate(asHeader(LOCAL_NOW), LOCAL_NOW)).toEqual({ kind: 'in-sync' });
  });

  it('reports an implausible header as unknown, not as agreement', () => {
    const aYear = 365 * 24 * 60 * 60 * 1000;
    expect(readServerDate(asHeader(LOCAL_NOW + aYear), LOCAL_NOW)).toEqual({ kind: 'unknown' });
  });

  it('refuses an implausible offset rather than breaking a working device', () => {
    const aYear = 365 * 24 * 60 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW + aYear), LOCAL_NOW)).toBeNull();
    expect(offsetFromServerDate(asHeader(LOCAL_NOW - aYear), LOCAL_NOW)).toBeNull();
  });

  it('accepts a difference at the edge of plausible drift', () => {
    const thirtySixHours = 36 * 60 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW + thirtySixHours), LOCAL_NOW)).toBe(thirtySixHours);
  });

  it('survives a missing or unparseable header', () => {
    for (const header of [null, undefined, '', 'not a date', 'Tue, 99 Xxx 2026 99:99:99 GMT']) {
      expect(offsetFromServerDate(header, LOCAL_NOW)).toBeNull();
    }
  });
});

describe('the correction applied to a signature timestamp', () => {
  beforeEach(() => {
    __resetServerClockForTests();
    vi.useFakeTimers();
    vi.setSystemTime(LOCAL_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts uncorrected, so an unknown clock behaves exactly as before', () => {
    expect(serverClockOffsetMs()).toBe(0);
    expect(serverNow()).toBe(LOCAL_NOW);
  });

  it('stamps the server’s clock once it has been seen', () => {
    const twentyMinutes = 20 * 60 * 1000;
    noteServerDate(asHeader(LOCAL_NOW + twentyMinutes), LOCAL_NOW);

    expect(serverNow()).toBe(LOCAL_NOW + twentyMinutes);
    expect(Math.abs(serverNow() - (LOCAL_NOW + twentyMinutes))).toBeLessThan(5 * 60 * 1000);
  });

  it('drops the correction when the device clock is put right', () => {
    noteServerDate(asHeader(LOCAL_NOW + 20 * 60 * 1000), LOCAL_NOW);
    expect(serverClockOffsetMs()).not.toBe(0);

    noteServerDate(asHeader(LOCAL_NOW), LOCAL_NOW);
    expect(serverClockOffsetMs()).toBe(0);
    expect(serverNow()).toBe(LOCAL_NOW);
  });

  it('keeps the last good correction when a header is missing', () => {
    const tenMinutes = 10 * 60 * 1000;
    noteServerDate(asHeader(LOCAL_NOW + tenMinutes), LOCAL_NOW);
    noteServerDate(null, LOCAL_NOW);
    expect(serverClockOffsetMs()).toBe(tenMinutes);
  });

  it('tracks the offset as it changes', () => {
    noteServerDate(asHeader(LOCAL_NOW + 10 * 60 * 1000), LOCAL_NOW);
    noteServerDate(asHeader(LOCAL_NOW + 30 * 60 * 1000), LOCAL_NOW);
    expect(serverClockOffsetMs()).toBe(30 * 60 * 1000);
  });

  it('defaults localNow to the real clock, so the caller need not pass one', () => {
    noteServerDate(asHeader(LOCAL_NOW + 8 * 60 * 1000));
    expect(serverClockOffsetMs()).toBe(8 * 60 * 1000);
  });
});

describe('the wiring that makes it matter', () => {
  const read = (rel: string) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', rel), 'utf8');

  it('signs with serverNow(), not Date.now()', () => {
    const api = read('lib/api.ts');
    expect(api).toContain('serverNow()');
    const at = api.indexOf('computeSignatureHeaders(');
    expect(at).toBeGreaterThan(-1);
    expect(api.slice(at, at + 220)).toContain('serverNow()');
  });

  it('learns the offset from every response', () => {
    const api = read('lib/api.ts');
    expect(api).toMatch(/noteServerDate\(response\.headers\.get\('date'\)\)/);
  });

  it('restores the persisted offset at start-up', () => {
    expect(read('app/_layout.tsx')).toContain('loadServerClockOffset()');
  });
});
