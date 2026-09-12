/**
 * Two things a customer met on the way in, and what was wrong with each.
 *
 * ## 1. "Send Money" offered one of the two ways to send money
 *
 * The balance card's primary button pushed straight to `/send-external`, the bank form. So the most
 * prominent button in the app skipped PulsePay-to-PulsePay entirely — the free route, and the whole
 * reason to use PulsePay rather than a bank app.
 *
 * `(tabs)/transfer` already presents both, PulsePay first, and its own docblock argues at length
 * that collapsing them was a mistake. But it is registered `href: null` — not a tab — so the only
 * way to it was a "Transfer" tile behind "View more" on Home. The choice existed and was unreachable
 * from the place anyone would look.
 *
 * ## 2. The offline screen read like a network tool
 *
 * `headlineFor` returned the diagnosis as the headline: "This device has no internet connection",
 * "The internet works, but this app cannot reach PulsePay". Accurate, and the wrong voice for the
 * first words a customer sees when their wallet will not open on a weak signal. The precision moved
 * one line down into `explanationFor`, which is where somebody hunting a cause reads.
 */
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

  it('opens the transfer chooser', () => {
    expect(card).toContain("router.push('/(tabs)/transfer')");
  });

  it('no longer jumps straight into the bank form', () => {
    expect(card).not.toContain("router.push('/send-external')");
  });

  it('leaves Add Money alone, which has only one destination', () => {
    expect(card).toContain("router.push('/add-money')");
  });

  it('the chooser it opens really does offer both routes, PulsePay first', () => {
    /*
     * Pointing at a chooser is only a fix while the chooser still chooses. Order asserted too: the
     * free route is the reason to use PulsePay and belongs above the bank.
     */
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
      // The words that made these read like diagnostics output.
      expect(headline.toLowerCase()).not.toContain('device');
      expect(headline.toLowerCase()).not.toContain('checks');
      // A headline, not a paragraph.
      expect(headline.length).toBeLessThan(40);
      expect(headline).not.toContain(',');
    },
  );

  it('keeps the plain confirmation for the healthy case, read inside /diagnostics', () => {
    // That one is answered to somebody who asked a direct question.
    expect(headlineFor('healthy')).toBe('Connection to PulsePay is working');
  });

  describe('and the front door does not announce success while refusing entry', () => {
    /*
     * The reported defect, and the reason this block exists rather than a rewritten string above.
     *
     * `app/index.tsx` called `headlineFor` for EVERY verdict. On the `healthy` verdict — transport
     * confirmed fine, session not confirmable — that produced a screen headed "Connection to
     * PulsePay is working", with a crossed-out cloud icon, "Your connection is fine" underneath, a
     * Try again button and a Sign in instead link.
     *
     * The test above passed throughout, because it asserted the string in isolation. The comment on
     * `headlineFor` asserted the assumption too: "only ever read inside /diagnostics". Both were
     * describing an intention the code did not honour, which is the whole reason it survived.
     *
     * ── THE TITLE IS NOW ONE STRING FOR ALL FIVE VERDICTS ─────────────────────
     *
     * The assertions below changed shape, and the change is a real one rather than an accommodation.
     * The front door's title was per-verdict — "You're offline", "We can't connect right now",
     * "PulsePay is having trouble", "Something is not quite right" — and all four answered a
     * question the customer had not asked. On this screen they asked to be let into their account;
     * what did not happen is the same fact whichever way the probes came out, and varying the title
     * meant the first words of the app changed under them as the probes landed.
     *
     * So the title is fixed at "Unable to load account" and the BODY carries the verdict — which is
     * where the per-verdict precision belongs, and where it is now asserted (see the group below).
     * `headlineFor` is untouched and still serves /diagnostics, so the assertions above still hold.
     */
    it('names what actually failed, whatever the probes found', () => {
      const headline = sessionRecoveryHeadlineFor('healthy');
      expect(headline).toBe(SESSION_RECOVERY_TITLE);
      expect(headline).toBe('Unable to load account');
      // The original defect: a success claim on a failure screen. Still absent, by construction.
      expect(headline.toLowerCase()).not.toContain('working');
      expect(headline.toLowerCase()).not.toContain('is fine');
    });

    it('does not draw a no-connection icon when the connection was just proven fine', () => {
      // The picture made the same claim the headline did, and was wrong in the same way.
      expect(sessionRecoveryIconFor('healthy')).toBe('alert-circle');
      expect(sessionRecoveryIconFor('offline')).toBe('wifi-off');
      expect(sessionRecoveryIconFor('ours_blocked')).toBe('cloud-off');
      // Nothing is known yet while the probes are in flight, so no claim either way.
      expect(sessionRecoveryIconFor(null)).toBe('cloud-off');
    });

    it.each(['offline', 'ours_blocked', 'ours_erroring', 'unknown', 'healthy'] as const)(
      'gives %s the same title, because the title is not about the connection',
      (verdict) => {
        /*
         * This used to assert the opposite for these four — that the front door DELEGATED to
         * `headlineFor` rather than keeping a second copy, so the two screens could not describe one
         * outcome two ways. That reasoning was about the CAUSE, and it was sound for a title that
         * named the cause.
         *
         * The title no longer names the cause; the body does, and the body is where the
         * no-second-copy rule now matters (asserted in the group below, which checks each verdict's
         * body is genuinely distinct rather than a near-copy). What is left for the title is the one
         * property that made varying it wrong: it must not change under the customer as the probes
         * land, which is exactly "the same for all five".
         */
        expect(sessionRecoveryHeadlineFor(verdict)).toBe(SESSION_RECOVERY_TITLE);
      },
    );

    it('does not reuse the /diagnostics headline, which answers a different question', () => {
      // The property the delegation assertion was protecting, kept: these two are not the same
      // string, and /diagnostics keeps its per-verdict wording untouched.
      for (const verdict of ['offline', 'ours_blocked', 'ours_erroring', 'healthy'] as const) {
        expect(sessionRecoveryHeadlineFor(verdict)).not.toBe(headlineFor(verdict));
      }
    });

    it('is what the front door actually renders', () => {
      /*
       * The assertion that would have caught the original. A correct helper is worth nothing if
       * the screen calls the other one, and that gap is exactly what happened here.
       *
       * `?? 'unknown'` because the title is now rendered from the first frame, before the probes
       * land — it makes no claim about the cause, so there is nothing to wait for.
       */
      const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
      expect(launch).toContain("sessionRecoveryHeadlineFor(verdict ?? 'unknown')");
      expect(launch).toContain('sessionRecoveryBodyFor(verdict)');
      expect(launch).toContain('sessionRecoveryIconFor(verdict)');
      expect(launch, 'the front door must not use the /diagnostics headline').not.toMatch(
        /[^y]headlineFor\(verdict\)/,
      );
      // And no hand-rolled icon ternary, which is where the wrong picture came from.
      expect(launch).not.toContain("verdict === 'offline' ? 'wifi-off'");
    });
  });

  it('still explains the cause precisely, one line down', () => {
    /*
     * The point of the change was to move the precision, not to lose it. Each explanation must
     * still distinguish the three causes, or the screen has become merely prettier.
     */
    const offline = explanationFor('offline', false);
    const blocked = explanationFor('ours_blocked', false);
    expect(offline).not.toBe(blocked);
    expect(offline.length).toBeGreaterThan(20);
    expect(blocked.length).toBeGreaterThan(20);
  });

  it('makes no accusation before the checks have run', () => {
    /*
     * The launch screen showed "Can't reach PulsePay" while the probes were still in flight — a
     * verdict before any evidence, and the first words of the app on a slow connection.
     *
     * ── "Reconnecting…" is gone, and the property is stronger without it ───────
     *
     * That placeholder existed because the TITLE used to name the cause, so it had to say something
     * non-committal until there was a cause to name. The title no longer names the cause at all —
     * it names what did not happen — so it is correct from the first frame and there is nothing to
     * hold.
     *
     * The body is what waits now, and it still makes no claim while the probes are in flight. That
     * is what this asserts: no verdict-bearing sentence may be rendered without a verdict.
     */
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain("Can't reach PulsePay");
    // The body is gated on a verdict having arrived, and says only that checking is in progress.
    expect(launch).toContain("verdict ? sessionRecoveryBodyFor(verdict) : 'Checking your connection…'");
  });
});

describe('the account-load screen tells the truth per verdict', () => {
  /*
   * The requested body — "We couldn't refresh your account data. Please check your connection and try
   * again." — is the DEFAULT, not the only answer, and this group is why.
   *
   * The screen runs real probes on mount: our own API and a neutral third-party endpoint. Three of
   * the five verdicts mean the probes have OBSERVED the customer's connection working. Telling those
   * customers to check their connection is the exact defect the probes were added to eliminate — the
   * certificate-pinning failure that cost three release builds was `ours_blocked`, where the phone
   * had working internet and this app alone could not reach its own API.
   */
  it('uses the requested body verbatim where it is true, and only there', () => {
    for (const verdict of ['offline', 'unknown'] as const) {
      expect(sessionRecoveryBodyFor(verdict)).toBe(SESSION_RECOVERY_BODY);
    }
    expect(SESSION_RECOVERY_BODY).toBe(
      "We couldn't refresh your account data. Please check your connection and try again.",
    );
  });

  it('never tells a customer to check a connection the probes just used', () => {
    /*
     * The load-bearing assertion in this file. `ours_blocked` had a neutral endpoint answer,
     * `ours_erroring` had OUR host answer, and `healthy` had everything answer — in all three the
     * connection is demonstrably not the problem.
     */
    for (const verdict of ['ours_blocked', 'ours_erroring', 'healthy'] as const) {
      const body = sessionRecoveryBodyFor(verdict);
      expect(body, verdict).not.toBe(SESSION_RECOVERY_BODY);
      expect(body.toLowerCase(), verdict).not.toMatch(/check your (connection|internet)/);
    }
  });

  it('says whose fault it is when the probes have established that', () => {
    // `ours_erroring` and `healthy` both mean the transport is fine, so the fault is ours to own.
    for (const verdict of ['ours_erroring', 'healthy'] as const) {
      expect(sessionRecoveryBodyFor(verdict).toLowerCase(), verdict).toMatch(/on (us|our side)/);
    }
  });

  it('gives every verdict a body, and the exceptions are distinct sentences', () => {
    // A "distinct" body that is a near-copy of the default would satisfy the negative above while
    // still sending the customer to look at their signal.
    const bodies = (['offline', 'ours_blocked', 'ours_erroring', 'healthy', 'unknown'] as const).map(
      sessionRecoveryBodyFor,
    );
    for (const body of bodies) expect(body.length).toBeGreaterThan(30);
    // offline and unknown share the default; the other three are one each.
    expect(new Set(bodies).size).toBe(4);
  });

  it('does not reintroduce the engineer-facing diagnosis', () => {
    /*
     * `explanationFor` names certificate pinning, DNS and the API host and ends "Send this screen to
     * support." Accurate, and the output of a network tool on the first screen a customer sees. It
     * stays on /diagnostics, and this is what keeps it there.
     */
    for (const verdict of ['offline', 'ours_blocked', 'ours_erroring', 'healthy', 'unknown'] as const) {
      const body = sessionRecoveryBodyFor(verdict).toLowerCase();
      for (const jargon of ['pinning', 'certificate', 'dns', 'endpoint', 'status code', 'transport layer']) {
        expect(body, `${verdict} says "${jargon}"`).not.toContain(jargon);
      }
      expect(body).not.toContain('send this screen');
    }
  });

  it('drops the two phrases that were reported as wrong', () => {
    /*
     * "You are still signed in." was appended to all five and is reassurance about a fear the title
     * no longer creates. "Your connection is fine" was the `healthy` body and reads as a shrug — it
     * told the customer what was NOT wrong and left them with nothing.
     */
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain('You are still signed in');
    for (const verdict of ['offline', 'ours_blocked', 'ours_erroring', 'healthy', 'unknown'] as const) {
      expect(sessionRecoveryBodyFor(verdict)).not.toContain('still signed in');
      expect(sessionRecoveryBodyFor(verdict)).not.toContain('Your connection is fine');
    }
  });

  it('offers support rather than a network diagnostic as the way out', () => {
    /*
     * The secondary link read "Why can't it connect?" and opened `/diagnostics`. That screen earned
     * its place — it is how a pinning failure is told apart from lost signal — but it is not what a
     * customer wants from here, which is a person.
     *
     * `/diagnostics` itself is deliberately NOT deleted; only this link to it. It stays reachable
     * from Settings, and the probes still run here and still shape the body above.
     */
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).toContain('Contact Support');
    expect(launch).toContain("router.push('/support')");
    expect(launch).not.toContain("Why can't it connect?");
    expect(launch).not.toContain("router.push('/diagnostics')");
    // The screen still exists — removing the link must not have removed the tool.
    expect(existsSync(path.join(REPO, 'artifacts/pulsepay-mobile/app/diagnostics.tsx'))).toBe(true);
  });

  it('runs the probes it words the copy from', () => {
    // Copy that claims a verdict is only honest while something is actually producing one.
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).toContain('runProbes()');
    expect(launch).toContain('classify(results)');
  });
});

describe('the retry backs off instead of inviting a hammering', () => {
  /*
   * The button called `initAuth()` immediately on every press, with nothing between them — and the
   * failures it is shown for are the ones that need a moment: no signal, an API mid-deploy, a captive
   * portal. Each press cost a real round trip with a 45-second ceiling on a connection already
   * struggling.
   */
  it('lets the first press through immediately', () => {
    // The common case: somebody walks back into signal and presses once.
    expect(backoffDelayMs(0)).toBe(0);
    expect(retryWaitSeconds(NO_RETRY_BACKOFF, Date.now())).toBe(0);
    expect(retryButtonLabel({ retrying: false, waitSeconds: 0 })).toBe('Retry');
  });

  it('doubles from about two seconds and caps, rather than growing without limit', () => {
    expect(backoffDelayMs(1)).toBe(2_000);
    expect(backoffDelayMs(2)).toBe(4_000);
    expect(backoffDelayMs(3)).toBe(8_000);
    expect(backoffDelayMs(4)).toBe(16_000);
    // The cap, and it holds for ever after. An uncapped doubling is how a backoff becomes a lockout.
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
    // A backoff that outlives a success is a punishment: the next genuine blip would open with a
    // 30-second wait for no reason.
    expect(afterSuccessfulRetry()).toEqual(NO_RETRY_BACKOFF);
  });

  it('counts the wait down in whole seconds, rounded up', () => {
    const backoff = { failures: 1, readyAt: 10_000 };
    expect(retryWaitSeconds(backoff, 5_000)).toBe(5);
    // Up, not down: rounding down shows "Retry in 0s" for most of the final second, which reads as
    // a stuck button.
    expect(retryWaitSeconds(backoff, 9_100)).toBe(1);
    expect(retryWaitSeconds(backoff, 10_000)).toBe(0);
    expect(retryWaitSeconds(backoff, 20_000)).toBe(0);
  });

  it('labels the wait in words, never with a spinner', () => {
    /*
     * `launchWiring.test.ts` forbids `ActivityIndicator` anywhere in `app/index.tsx` — the whole
     * point of the brand launch reveal was to remove the spinner-on-an-empty-canvas. A countdown
     * also says more: it tells the customer the button is waiting rather than broken.
     */
    expect(retryButtonLabel({ retrying: false, waitSeconds: 4 })).toBe('Retry in 4s');
    expect(retryButtonLabel({ retrying: true, waitSeconds: 0 })).toBe('Trying…');
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain('ActivityIndicator');
  });

  it('is the schedule the screen actually uses, and it disables the button while waiting', () => {
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).toContain('retryButtonLabel({ retrying, waitSeconds })');
    expect(launch).toContain('disabled={retrying || waitSeconds > 0}');
    // Guarded as well as disabled: `disabled` is advisory for a hardware keyboard or an
    // accessibility action.
    expect(launch).toContain('if (retrying || waitSeconds > 0) return;');
    expect(launch).toContain('afterFailedRetry(current, Date.now())');
    expect(launch).toContain('afterSuccessfulRetry()');
  });

  it('keeps the schedule out of the screen, so it can be tested at all', () => {
    // `app/index.tsx` cannot be imported here — react-native's Flow entry point — so a schedule
    // written inline would be unverifiable, and an unverified backoff is how a 30-second cap ships
    // as 30 minutes.
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).toContain("from '@/lib/retryBackoff'");
    expect(launch).not.toMatch(/\[\s*0,\s*2_?000/);
  });
});
