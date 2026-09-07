/**
 * "Is this phone running the code we just shipped?"
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The failure this pins
 *
 * A bug was chased for days from the wrong end. Backend deploys were verified from outside the
 * container. Provider vends were verified directly against VTpass — airtime, data, electricity and
 * DStv all returned TRANSACTION SUCCESSFUL. The app still did not work, so the reasonable conclusion
 * was that the server must be lying.
 *
 * It was not. The phone was running JavaScript published the previous evening, and nothing in the app
 * could say so. The two fields that look like they should answer it — `version` and `buildNumber` —
 * cannot: both are read from `expoConfig`, which is part of the update manifest, so an OTA replaces
 * them. They describe the bundle's opinion of itself, not when it was published.
 *
 * Worse, there are two independent ways to be permanently frozen and NEITHER reports an error:
 *
 *   - a build only receives updates published to ITS channel. The `production` channel has never had
 *     a single update published to it, so a store build is stuck for ever on what it shipped with;
 *   - `runtimeVersion` is `nativeVersion`, so an update only reaches builds from the same version and
 *     versionCode.
 *
 * So the property under test is not formatting. It is that each of those states produces a DIFFERENT
 * and correctly-alarming sentence, because the whole point is that somebody reading it should stop
 * debugging the server.
 */
import { describe, expect, it } from 'vitest';

import { describeBundleAge } from '../diagnosticsLogic';

const NOW = Date.parse('2026-09-07T06:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('a build that can receive updates', () => {
  it('says so plainly when the bundle is fresh', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(10 * 60_000),
      now: NOW,
    });
    expect(r.tone).toBe('ok');
    expect(r.text).toMatch(/up to date/i);
  });

  it('warns once the bundle is hours old', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(9 * HOUR),
      now: NOW,
    });
    expect(r.tone).toBe('warn');
    expect(r.text).toContain('9 hours ago');
    // The remedy, because two cold starts is not something anybody guesses.
    expect(r.text).toMatch(/close and reopen/i);
  });

  it('is emphatic once it is a day behind', () => {
    /*
     * The real case. Fixes are published the same day they are merged, so a day-old bundle means the
     * phone is definitely behind the server it is talking to — exactly the state that made a healthy
     * backend look broken.
     */
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(2 * DAY + 3 * HOUR),
      now: NOW,
    });
    expect(r.tone).toBe('bad');
    expect(r.text).toContain('2 days ago');
    expect(r.text).toMatch(/not in it/i);
  });

  it('names the channel, because that is half the diagnosis', () => {
    /*
     * "Published 3 hours ago" is not enough on its own: an update published to `preview` does nothing
     * for a phone on `production`. The channel has to be in the sentence.
     */
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'production',
      bundleCreatedAt: ago(5 * HOUR),
      now: NOW,
    });
    expect(r.text).toContain('production');
  });

  it('pluralises one day correctly', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: ago(DAY + HOUR),
      now: NOW,
    });
    expect(r.text).toContain('1 day ago');
    expect(r.text).not.toContain('1 days');
  });
});

describe('a build that has never been updated', () => {
  it('says the code is the one compiled in, and names the channel it is waiting on', () => {
    /*
     * THE worst case, and the one that looks most normal. A store build subscribes to `production`,
     * nothing has ever been published there, so it runs its compiled JavaScript for ever. No error,
     * no warning, no way to recover except installing a new binary.
     */
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: true,
      updateChannel: 'production',
      bundleCreatedAt: null,
      now: NOW,
    });
    expect(r.tone).toBe('bad');
    expect(r.text).toMatch(/compiled into the app/i);
    expect(r.text).toContain('production');
    // And it must say what the consequence is, not merely state a fact.
    expect(r.text).toMatch(/new app is installed/i);
  });

  it('treats a missing publish date as embedded, not as fresh', () => {
    /*
     * Fail toward alarm. Reporting "up to date" for a bundle whose age is unknown is how this whole
     * class of confusion started.
     */
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: null,
      now: NOW,
    });
    expect(r.tone).toBe('bad');
  });

  it('never reports "up to date" for an unparseable date', () => {
    const r = describeBundleAge({
      updatesEnabled: true,
      runningEmbeddedBundle: false,
      updateChannel: 'preview',
      bundleCreatedAt: 'not-a-date',
      now: NOW,
    });
    expect(r.tone).not.toBe('ok');
  });
});

describe('a development build', () => {
  it('says updates are off rather than claiming freshness', () => {
    /*
     * Not a fault — but it must not read as "up to date", because in this mode the JavaScript comes
     * from whatever the dev server is serving, which is a different question entirely.
     */
    const r = describeBundleAge({
      updatesEnabled: false,
      runningEmbeddedBundle: true,
      updateChannel: '(none)',
      bundleCreatedAt: null,
      now: NOW,
    });
    expect(r.tone).toBe('warn');
    expect(r.text).toMatch(/development/i);
    expect(r.text).not.toMatch(/up to date/i);
  });
});

/**
 * The bill request budget must exceed the SERVER's vend deadline.
 * ─────────────────────────────────────────────────────────────────────────────
 * Three numbers have to stay in order, and they live in two different codebases:
 *
 *     44.7s   slowest 9PSB sandbox vend actually observed (DStv billspayment/pay)
 *     60s     PSB_VAS_SANDBOX_VEND_TIMEOUT_MS - the server's deadline for a vend
 *     90s     BILL_REQUEST_TIMEOUT_MS - this client's budget for a bill purchase
 *
 * Get the last two the wrong way round and the app abandons a request the server goes on to complete,
 * which is exactly the "unresolved payment" bug this whole sequence began with — just moved to the
 * client end. The api-server suite asserts the same relationship from its side; this is the half that
 * can be checked without importing the server.
 */
describe('the bill request budget', () => {
  it('leaves room above the server vend deadline', async () => {
    const { BILL_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS } = await import('../apiTimeouts');
    const SERVER_VEND_DEADLINE_MS = 60_000;
    expect(BILL_REQUEST_TIMEOUT_MS).toBeGreaterThan(SERVER_VEND_DEADLINE_MS);
    // And it must be longer than the ordinary budget, or it would not be worth having.
    expect(BILL_REQUEST_TIMEOUT_MS).toBeGreaterThan(DEFAULT_REQUEST_TIMEOUT_MS);
  });

  it('does not raise the DEFAULT budget, which would slow every failed read', async () => {
    /*
     * A hung read must still fail fast. Every call other than a vend answers in under a second, so
     * making the global default 90s would hold a customer for a minute and a half on any dead request.
     */
    const { DEFAULT_REQUEST_TIMEOUT_MS } = await import('../apiTimeouts');
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(45_000);
  });
});
