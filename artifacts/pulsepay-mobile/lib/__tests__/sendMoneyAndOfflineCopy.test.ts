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
import fs from 'node:fs';
import path from 'node:path';

import {
  explanationFor,
  headlineFor,
  sessionRecoveryHeadlineFor,
  sessionRecoveryIconFor,
} from '../diagnosticsLogic';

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
     */
    it('names what actually failed instead of confirming the connection', () => {
      const headline = sessionRecoveryHeadlineFor('healthy');
      expect(headline).toBe("We couldn't load your account");
      // The specific contradiction: a success claim on a failure screen.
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

    it.each(['offline', 'ours_blocked', 'ours_erroring', 'unknown'] as const)(
      'delegates %s rather than keeping a second copy of it',
      (verdict) => {
        /*
         * A transport failure is the same fact on both screens. Restating those four here is how
         * the front door and /diagnostics would end up describing one outcome two ways — which is
         * the class of bug this whole file exists to prevent.
         */
        expect(sessionRecoveryHeadlineFor(verdict)).toBe(headlineFor(verdict));
      },
    );

    it('is what the front door actually renders', () => {
      /*
       * The assertion that would have caught the original. A correct helper is worth nothing if
       * the screen calls the other one, and that gap is exactly what happened here.
       */
      const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
      expect(launch).toContain('sessionRecoveryHeadlineFor(verdict)');
      expect(launch).toContain('sessionRecoveryIconFor(verdict)');
      expect(launch, 'the front door must not use the /diagnostics headline').not.toMatch(
        /headlineFor\(verdict\)/,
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
     */
    const launch = codeOnly(read('artifacts/pulsepay-mobile/app/index.tsx'));
    expect(launch).not.toContain("Can't reach PulsePay");
    expect(launch).toContain('Reconnecting');
  });
});
