/**
 * A wrong phone clock must not stop somebody moving their own money.
 *
 * ## The failure
 *
 * Reported from a card withdrawal: the PIN sheet said
 *
 *   "We could not verify this device. Please sign out and sign in again to re-secure it, then try
 *    once more."
 *
 * Three different server-side outcomes produce that one message, and they are deliberately
 * indistinguishable to the client so a forger learns nothing from the response — see
 * `verifySignedRequest`. Two of them are repaired by the advice it gives, because signing in
 * re-issues the signing secret:
 *
 *   · the device never persisted its secret (a transient Keystore failure), and
 *   · the secret was since re-issued to another device, so this one's is stale.
 *
 * The third is not. `stale_timestamp` fires when the signature's stamp is more than five minutes
 * from the server's clock, and the stamp came from `Date.now()` — the DEVICE clock. Signing out and
 * back in does not touch the clock, so the next attempt fails identically and there is no way out
 * of it from inside the app. It is the same shape as the key-derivation bug recorded in the
 * api-server's `signingKeyFromSecret`: a permanent refusal whose only published remedy reproduces
 * it.
 *
 * A wrong clock is not exotic. A handset that has been off for a while, or has no SIM and therefore
 * no network time, or sits in a hand-set time zone, drifts past five minutes easily.
 *
 * ## The fix these tests cover
 *
 * Every HTTP response carries a `Date` header, so the server's clock can be learned at no cost and
 * the signature stamped on it instead. The decision of whether a given header tells us anything is
 * the part worth pinning, so it is a pure exported function.
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

import {
  __resetServerClockForTests,
  noteServerDate,
  offsetFromServerDate,
  readServerDate,
  serverClockOffsetMs,
  serverNow,
} from '../serverClock';

/** 2026-09-22T11:00:00.000Z, as a fixed local "now" to reason against. */
const LOCAL_NOW = Date.UTC(2026, 8, 22, 11, 0, 0);
const asHeader = (ms: number) => new Date(ms).toUTCString();

describe('deciding what a Date header tells us', () => {
  it('reads a clock that is behind as a positive offset', () => {
    // The phone says 11:00; the server says 11:20. The phone is twenty minutes behind.
    const twentyMinutes = 20 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW + twentyMinutes), LOCAL_NOW)).toBe(twentyMinutes);
  });

  it('reads a clock that is ahead as a negative offset', () => {
    const anHour = 60 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW - anHour), LOCAL_NOW)).toBe(-anHour);
  });

  it('ignores sub-second differences, which are network delay and not a wrong clock', () => {
    /*
     * A correct clock still shows a small difference, because the response took time to arrive.
     * Treating that as an offset would rewrite the timestamp on every request and write to storage
     * constantly for no benefit.
     *
     * Expressed in ISO rather than through `asHeader`: an HTTP-date is whole seconds, so
     * `toUTCString()` floors any sub-second value to a whole-second difference and the case cannot
     * be constructed that way. `Date.parse` accepts both formats.
     */
    const iso = (ms: number) => new Date(ms).toISOString();
    expect(readServerDate(iso(LOCAL_NOW + 400), LOCAL_NOW)).toEqual({ kind: 'in-sync' });
    expect(readServerDate(iso(LOCAL_NOW - 999), LOCAL_NOW)).toEqual({ kind: 'in-sync' });
    expect(offsetFromServerDate(iso(LOCAL_NOW + 400), LOCAL_NOW)).toBeNull();
  });

  it('separates "no information" from "the clocks agree"', () => {
    /*
     * This distinction is the defect these tests caught in the first version of this module, which
     * returned a bare `number | null` and treated both cases as null. A response without a `Date`
     * header then CLEARED a correction the device was relying on, putting it straight back into the
     * failure the module exists to remove — one proxy, mid-session, silently.
     */
    expect(readServerDate(null, LOCAL_NOW)).toEqual({ kind: 'unknown' });
    expect(readServerDate('not a date', LOCAL_NOW)).toEqual({ kind: 'unknown' });
    expect(readServerDate(asHeader(LOCAL_NOW), LOCAL_NOW)).toEqual({ kind: 'in-sync' });
  });

  it('reports an implausible header as unknown, not as agreement', () => {
    // Same reason: it must not be able to clear a good correction.
    const aYear = 365 * 24 * 60 * 60 * 1000;
    expect(readServerDate(asHeader(LOCAL_NOW + aYear), LOCAL_NOW)).toEqual({ kind: 'unknown' });
  });

  it('refuses an implausible offset rather than breaking a working device', () => {
    /*
     * A header a year out is not clock drift — it is a broken intermediary, or a cached response
     * replayed from disk. Trusting it would take a handset that was signing correctly and stop it,
     * which is a worse outcome than leaving a genuinely wrong clock uncorrected.
     */
    const aYear = 365 * 24 * 60 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW + aYear), LOCAL_NOW)).toBeNull();
    expect(offsetFromServerDate(asHeader(LOCAL_NOW - aYear), LOCAL_NOW)).toBeNull();
  });

  it('accepts a difference at the edge of plausible drift', () => {
    // Two days is the ceiling; a day and a half must still be honoured.
    const thirtySixHours = 36 * 60 * 60 * 1000;
    expect(offsetFromServerDate(asHeader(LOCAL_NOW + thirtySixHours), LOCAL_NOW)).toBe(thirtySixHours);
  });

  it('survives a missing or unparseable header', () => {
    // Never throws on the response path of every request in the app.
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
    /*
     * THE BUG, in one assertion. The phone's clock is twenty minutes slow, which is four times the
     * five-minute window the server allows, so every signed request it made was refused. The stamp
     * is now the server's time and the request verifies.
     */
    const twentyMinutes = 20 * 60 * 1000;
    noteServerDate(asHeader(LOCAL_NOW + twentyMinutes), LOCAL_NOW);

    expect(serverNow()).toBe(LOCAL_NOW + twentyMinutes);
    // And within the window the server actually enforces.
    expect(Math.abs(serverNow() - (LOCAL_NOW + twentyMinutes))).toBeLessThan(5 * 60 * 1000);
  });

  it('drops the correction when the device clock is put right', () => {
    /*
     * A phone that finds network time fixes itself, and a stale correction would then push the stamp
     * out of the window in the other direction — turning the fix into the bug.
     */
    noteServerDate(asHeader(LOCAL_NOW + 20 * 60 * 1000), LOCAL_NOW);
    expect(serverClockOffsetMs()).not.toBe(0);

    noteServerDate(asHeader(LOCAL_NOW), LOCAL_NOW);
    expect(serverClockOffsetMs()).toBe(0);
    expect(serverNow()).toBe(LOCAL_NOW);
  });

  it('keeps the last good correction when a header is missing', () => {
    // A proxy that strips `Date` must not silently undo a correction the app is relying on.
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
    // The production call site passes only the header.
    noteServerDate(asHeader(LOCAL_NOW + 8 * 60 * 1000));
    expect(serverClockOffsetMs()).toBe(8 * 60 * 1000);
  });
});

describe('the wiring that makes it matter', () => {
  const read = (rel: string) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', rel), 'utf8');

  it('signs with serverNow(), not Date.now()', () => {
    /*
     * The one line the whole fix comes down to. If this reverts to the device clock, a wrong-clock
     * handset silently stops being able to move money again — and the error it shows blames the
     * device and recommends a remedy that cannot work.
     */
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
    // Otherwise the first signed request of a cold start is the one that fails.
    expect(read('app/_layout.tsx')).toContain('loadServerClockOffset()');
  });
});
