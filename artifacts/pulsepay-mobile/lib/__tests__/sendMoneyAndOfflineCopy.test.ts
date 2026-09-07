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

import { explanationFor, headlineFor } from '../diagnosticsLogic';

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
