/**
 * On-device connection diagnostics.
 *
 * ## Why this exists
 *
 * "Network request failed" is React Native's message for every failure below HTTP. No
 * signal, DNS, a captive portal, a wrong API host and a certificate the app refuses all
 * produce that one string, and all of them look identical on the sign-in screen.
 *
 * Three builds were spent guessing between them. One of those rounds was lost to not
 * knowing whether the handset was even running the build with the fix, because nothing in
 * the app showed its own version.
 *
 * The distinction that mattered every single time was: does this phone have working
 * internet while being unable to reach PulsePay specifically? That is what pinning a
 * rotated certificate looks like, and it is nothing like a lost signal. So it is what these
 * tests are mostly about.
 */
import { describe, expect, it } from 'vitest';
import {
  classify,
  describeProbe,
  explanationFor,
  headlineFor,
  type ProbeResult,
} from '../diagnosticsLogic';

const ours = (ok: boolean, status = 200): ProbeResult => ({
  label: 'PulsePay API',
  url: 'https://pulsepay.com.ng/api/health',
  isOurs: true,
  outcome: ok
    ? { ok: true, status, ms: 120 }
    : { ok: false, ms: 9000, errorName: 'TypeError', errorMessage: 'Network request failed' },
});

const neutral = (ok: boolean): ProbeResult => ({
  label: 'Internet reference',
  url: 'https://clients3.google.com/generate_204',
  isOurs: false,
  outcome: ok
    ? { ok: true, status: 204, ms: 90 }
    : { ok: false, ms: 9000, errorName: 'TypeError', errorMessage: 'Network request failed' },
});

describe('classifying what responded', () => {
  it('calls it OFFLINE when nothing answers, including a neutral endpoint', () => {
    expect(classify([ours(false), neutral(false)])).toBe('offline');
  });

  it('calls it OURS_BLOCKED when the internet works but we do not', () => {
    /*
     * The case that mattered. On 2026-09-01 the certificate for pulsepay.com.ng was
     * reissued by a different CA and pinning rejected every request — while the phone
     * browsed the web perfectly. From the sign-in screen that was indistinguishable from
     * no signal, and the app had no way to say otherwise.
     */
    expect(classify([ours(false), neutral(true)])).toBe('ours_blocked');
  });

  it('calls it HEALTHY only when our own host returned a success status', () => {
    expect(classify([ours(true), neutral(true)])).toBe('healthy');
  });

  it('does not claim healthy when our host answered with an error status', () => {
    // A diagnostic that says "everything is fine" to somebody staring at an error screen is
    // worse than one that admits it does not know.
    expect(classify([ours(true, 502), neutral(true)])).toBe('ours_erroring');
    expect(classify([ours(true, 403), neutral(true)])).toBe('ours_erroring');
  });

  it('is UNKNOWN with no probes, or with no probe of our own host', () => {
    expect(classify([])).toBe('unknown');
    expect(classify([neutral(true)])).toBe('unknown');
  });

  it('treats one reachable PulsePay endpoint as reachable even if another fails', () => {
    const site: ProbeResult = { ...ours(false), label: 'PulsePay site', url: 'https://pulsepay.com.ng' };
    expect(classify([ours(true), site, neutral(true)])).toBe('healthy');
  });
});

describe('what the customer is told', () => {
  it('names certificate pinning first when it is enabled and we are unreachable', () => {
    const text = explanationFor('ours_blocked', true);
    expect(text).toMatch(/pinning/i);
    expect(text).toMatch(/ENABLED/);
  });

  it('explicitly rules pinning OUT when it is disabled, instead of staying vague', () => {
    /*
     * Worth being definite about. Half of the time lost to this was spent re-testing a
     * hypothesis that had already been eliminated; a screen that says "this is not pinning"
     * is what stops that happening again.
     */
    const text = explanationFor('ours_blocked', false);
    expect(text).toMatch(/not pinning/i);
    expect(text).toMatch(/DNS|blocks it|host/i);
  });

  it('does not blame the network when the network demonstrably worked', () => {
    expect(explanationFor('ours_erroring', false)).toMatch(/not a network problem/i);
    expect(explanationFor('healthy', false)).toMatch(/above the network/i);
  });

  it('tells someone genuinely offline to check their connection', () => {
    expect(explanationFor('offline', false)).toMatch(/mobile data|Wi-Fi/i);
  });

  it('has a headline for every verdict', () => {
    for (const v of ['offline', 'ours_blocked', 'ours_erroring', 'healthy', 'unknown'] as const) {
      expect(headlineFor(v).length).toBeGreaterThan(10);
    }
  });
});

describe('the per-probe line', () => {
  it('reports the status and timing on success', () => {
    expect(describeProbe(ours(true))).toBe('PulsePay API: HTTP 200 in 120ms');
  });

  it('reports the error NAME and MESSAGE verbatim on failure', () => {
    // Verbatim on purpose: "Network request failed" alone is what we already had and could
    // not act on, so the name is carried alongside it rather than the text being reworded.
    expect(describeProbe(ours(false))).toBe(
      'PulsePay API: FAILED in 9000ms — TypeError: Network request failed',
    );
  });
});
