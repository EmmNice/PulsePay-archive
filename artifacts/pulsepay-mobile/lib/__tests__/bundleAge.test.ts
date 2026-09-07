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
