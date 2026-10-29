import { describe, it, expect } from 'vitest';
import fs, { existsSync } from 'node:fs';
import path from 'node:path';

import {
  explanationFor,
  headlineFor,
  SESSION_RECOVERY_BODY,
  SESSION_RECOVERY_TITLE,
  sessionRecoveryBodyFor,
  sessionRecoveryHeadlineFor,
  sessionRecoveryIconFor,
} from '../diagnosticsLogic';
import {
  afterFailedRetry,
  afterSuccessfulRetry,
  backoffDelayMs,
  NO_RETRY_BACKOFF,
  RETRY_BACKOFF_STEPS_MS,
  retryButtonLabel,
  retryWaitSeconds,
} from '../retryBackoff';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('Send Money offers the choice, not just the bank', () => {
  const card = codeOnly(read('artifacts/pulsepay-mobile/components/BalanceCard.tsx'));

  it('has no Send or Add Money buttons under the balance, as on Kuda', () => {
    expect(card).not.toContain("router.push('/(tabs)/transfer')");
    expect(card).not.toContain('Send Money');
  });

  it('no longer jumps straight into the bank form', () => {
    expect(card).not.toContain("router.push('/send-external')");
  });

  it('keeps Add Money one tap away on the Send screen', () => {
    expect(codeOnly(read('artifacts/pulsepay-mobile/app/(tabs)/transfer.tsx'))).toContain("route: '/add-money'");
  });

  it('the chooser it opens really does offer both routes, PulsePay first', () => {
    const chooser = codeOnly(read('artifacts/pulsepay-mobile/app/(tabs)/transfer.tsx'));
    expect(chooser).toContain("route: '/send-internal'");
    expect(chooser).toContain("route: '/send-external'");
    expect(chooser.indexOf("route: '/send-internal'")).toBeLessThan(
      chooser.indexOf("route: '/send-external'"),
    );
  });
});

describe('the offline screen speaks to a customer, not a network engineer', () => {
  it('leads with the person, not their hardware', () => {
    expect(headlineFor('offline')).toBe("You're offline");
  });

  it('says we cannot connect rather than blaming the app', () => {
    expect(headlineFor('ours_blocked')).toBe("We can't connect right now");
  });

  it('owns an error on our side', () => {
    expect(headlineFor('ours_erroring')).toBe('PulsePay is having trouble');
  });

  it.each(['offline', 'ours_blocked', 'ours_erroring', 'unknown'] as const)(
    'the %s headline reads as a sentence to a person, not a probe result',
    (verdict) => {
      const headline = headlineFor(verdict);
      expect(headline.toLowerCase()).not.toContain('device');
      expect(headline.toLowerCase()).not.toContain('checks');
      expect(headline.length).toBeLessThan(40);
      expect(headline).not.toContain(',');
    },
  );

  it('keeps the plain confirmation for the healthy case, read inside /diagnostics', () => {
    expect(headlineFor('healthy')).toBe('Connection to PulsePay is working');
  });

  describe('and the front door does not announce success while refusing entry', () => {
    it('names what actually failed, whatever the probes found', () => {
      const headline = sessionRecoveryHeadlineFor('healthy');
      expect(headline).toBe(SESSION_RECOVERY_TITLE);
      expect(headline).toBe('Unable to load account');
      expect(headline.toLowerCase()).not.toContain('working');
      expect(headline.toLowerCase()).not.toContain('is fine');
    });

    it('does not draw a no-connection icon when the connection was just proven fine', () => {
      expect(sessionRecoveryIconFor('healthy')).toBe('alert-circle');
      expect(sessionRecoveryIconFor('offline')).toBe('wifi-off');
      expect(sessionRecoveryIconFor('ours_blocked')).toBe('cloud-off');
      expect(sessionRecoveryIconFor(null)).toBe('cloud-off');
    });

    it.each(['offline', 'ours_blocked', 'ours_erroring', 'unknown', 'healthy'] as const)(
      'gives %s the same title, because the title is not about the connection',
      (verdict) => {
        expect(sessionRecoveryHeadlineFor(verdict)).toBe(SESSION_RECOVERY_TITLE);
      },
    );

    it('does not reuse the /diagnostics headline, which answers a different question', () => {
      for (const verdict of ['offline', 'ours_blocked', 'ours_erroring', 'healthy'] as const) {
        expect(sessionRecoveryHeadlineFor(verdict)).not.toBe(headlineFor(verdict));
      }
    });

    it('is what the front door actually renders', () => {
      const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
      expect(launch).toContain("sessionRecoveryHeadlineFor(verdict ?? 'unknown')");
      expect(launch).toContain('sessionRecoveryBodyFor(verdict)');
      expect(launch).toContain('sessionRecoveryIconFor(verdict)');
      expect(launch, 'the front door must not use the /diagnostics headline').not.toMatch(
        /[^y]headlineFor\(verdict\)/,
      );
      expect(launch).not.toContain("verdict === 'offline' ? 'wifi-off'");
    });
  });

  it('still explains the cause precisely, one line down', () => {
    const offline = explanationFor('offline', false);
    const blocked = explanationFor('ours_blocked', false);
    expect(offline).not.toBe(blocked);
    expect(offline.length).toBeGreaterThan(20);
    expect(blocked.length).toBeGreaterThan(20);
  });

  it('makes no accusation before the checks have run', () => {
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain("Can't reach PulsePay");
    expect(launch).toContain("verdict ? sessionRecoveryBodyFor(verdict) : 'Checking your connection…'");
  });
});

describe('the account-load screen tells the truth per verdict', () => {
  it('uses the requested body verbatim where it is true, and only there', () => {
    for (const verdict of ['offline', 'unknown'] as const) {
      expect(sessionRecoveryBodyFor(verdict)).toBe(SESSION_RECOVERY_BODY);
    }
    expect(SESSION_RECOVERY_BODY).toBe(
      "We couldn't reach your account just now. Check that you're connected to the internet, then tap Retry.",
    );
  });

  it('never tells a customer to check a connection the probes just used', () => {
    for (const verdict of ['ours_blocked', 'ours_erroring', 'healthy'] as const) {
      const body = sessionRecoveryBodyFor(verdict);
      expect(body, verdict).not.toBe(SESSION_RECOVERY_BODY);
      expect(body.toLowerCase(), verdict).not.toMatch(/check your (connection|internet)/);
    }
  });

  it('says whose fault it is when the probes have established that', () => {
    for (const verdict of ['ours_erroring', 'healthy'] as const) {
      expect(sessionRecoveryBodyFor(verdict).toLowerCase(), verdict).toMatch(/on (us|our side)/);
    }
  });

  it('gives every verdict a body, and the exceptions are distinct sentences', () => {
    const bodies = (['offline', 'ours_blocked', 'ours_erroring', 'healthy', 'unknown'] as const).map(
      sessionRecoveryBodyFor,
    );
    for (const body of bodies) expect(body.length).toBeGreaterThan(30);
    expect(new Set(bodies).size).toBe(4);
  });

  it('does not reintroduce the engineer-facing diagnosis', () => {
    for (const verdict of ['offline', 'ours_blocked', 'ours_erroring', 'healthy', 'unknown'] as const) {
      const body = sessionRecoveryBodyFor(verdict).toLowerCase();
      for (const jargon of ['pinning', 'certificate', 'dns', 'endpoint', 'status code', 'transport layer']) {
        expect(body, `${verdict} says "${jargon}"`).not.toContain(jargon);
      }
      expect(body).not.toContain('send this screen');
    }
  });

  it('drops the two phrases that were reported as wrong', () => {
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain('You are still signed in');
    for (const verdict of ['offline', 'ours_blocked', 'ours_erroring', 'healthy', 'unknown'] as const) {
      expect(sessionRecoveryBodyFor(verdict)).not.toContain('still signed in');
      expect(sessionRecoveryBodyFor(verdict)).not.toContain('Your connection is fine');
    }
  });

  it('offers only Retry — no in-app support link, which needs the connection that is missing', () => {
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain('Contact Support');
    expect(launch).not.toContain("router.push('/support')");
    expect(launch).toContain('testID="button-retry-session"');
    expect(launch).not.toContain("Why can't it connect?");
    expect(launch).not.toContain("router.push('/diagnostics')");
    expect(existsSync(path.join(REPO, 'artifacts/pulsepay-mobile/app/diagnostics.tsx'))).toBe(true);
  });

  it('runs the probes it words the copy from', () => {
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).toContain('runProbes()');
    expect(launch).toContain('classify(results)');
  });
});

describe('the retry backs off instead of inviting a hammering', () => {
  it('lets the first press through immediately', () => {
    expect(backoffDelayMs(0)).toBe(0);
    expect(retryWaitSeconds(NO_RETRY_BACKOFF, Date.now())).toBe(0);
    expect(retryButtonLabel({ retrying: false, waitSeconds: 0 })).toBe('Retry');
  });

  it('doubles from about two seconds and caps, rather than growing without limit', () => {
    expect(backoffDelayMs(1)).toBe(2_000);
    expect(backoffDelayMs(2)).toBe(4_000);
    expect(backoffDelayMs(3)).toBe(8_000);
    expect(backoffDelayMs(4)).toBe(16_000);
    expect(backoffDelayMs(5)).toBe(30_000);
    expect(backoffDelayMs(50)).toBe(30_000);
    expect(Math.max(...RETRY_BACKOFF_STEPS_MS)).toBeLessThanOrEqual(30_000);
  });

  it('arms the wait only after a retry that failed', () => {
    const now = 1_000_000;
    const first = afterFailedRetry(NO_RETRY_BACKOFF, now);
    expect(first).toEqual({ failures: 1, readyAt: now + 2_000 });
    expect(afterFailedRetry(first, now + 2_000)).toEqual({ failures: 2, readyAt: now + 6_000 });
  });

  it('resets the schedule when a retry works', () => {
    expect(afterSuccessfulRetry()).toEqual(NO_RETRY_BACKOFF);
  });

  it('counts the wait down in whole seconds, rounded up', () => {
    const backoff = { failures: 1, readyAt: 10_000 };
    expect(retryWaitSeconds(backoff, 5_000)).toBe(5);
    expect(retryWaitSeconds(backoff, 9_100)).toBe(1);
    expect(retryWaitSeconds(backoff, 10_000)).toBe(0);
    expect(retryWaitSeconds(backoff, 20_000)).toBe(0);
  });

  it('labels the wait in words, never with a spinner', () => {
    expect(retryButtonLabel({ retrying: false, waitSeconds: 4 })).toBe('Retry in 4s');
    expect(retryButtonLabel({ retrying: true, waitSeconds: 0 })).toBe('Trying…');
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain('ActivityIndicator');
  });

  it('is the schedule the screen actually uses, and it disables the button while waiting', () => {
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).toContain('retryButtonLabel({ retrying, waitSeconds })');
    expect(launch).toContain('disabled={retrying || waitSeconds > 0}');
    expect(launch).toContain('if (retrying || waitSeconds > 0) return;');
    expect(launch).toContain('afterFailedRetry(current, Date.now())');
    expect(launch).toContain('afterSuccessfulRetry()');
  });

  it('keeps the schedule out of the screen, so it can be tested at all', () => {
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).toContain("from '@/lib/retryBackoff'");
    expect(launch).not.toMatch(/\[\s*0,\s*2_?000/);
  });
});
