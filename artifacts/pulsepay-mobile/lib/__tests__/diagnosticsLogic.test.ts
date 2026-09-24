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
    expect(classify([ours(false), neutral(true)])).toBe('ours_blocked');
  });

  it('calls it HEALTHY only when our own host returned a success status', () => {
    expect(classify([ours(true), neutral(true)])).toBe('healthy');
  });

  it('does not claim healthy when our host answered with an error status', () => {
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
    expect(describeProbe(ours(false))).toBe(
      'PulsePay API: FAILED in 9000ms — TypeError: Network request failed',
    );
  });
});
