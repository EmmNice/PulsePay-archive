/**
 * The address form has to be openable after onboarding, or the postcode cannot be added.
 *
 * ## The bug
 *
 * `app/onboarding/profile.tsx` is the only screen that writes the customer's address, and the only
 * one with a postcode field. It began with:
 *
 *     if (status.complete) { router.replace('/(tabs)'); return; }
 *
 * The intent was right — a finished customer must not be dropped back into the onboarding funnel —
 * but it was implemented as "you may not open this screen at all".
 *
 * So when a postcode became required for a USD card, the notice on New Card correctly routed
 * customers here, and every customer who had already onboarded was bounced to Home before the form
 * rendered. The field shipped and was unreachable by exactly the people who needed it. Nobody could
 * add a postcode, and nobody could be told how to.
 *
 * These assert the three properties that make it usable, on source text because the screen is an
 * expo-router file whose navigation is the behaviour under test.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const screen = codeOnly(read('artifacts/pulsepay-mobile/app/onboarding/profile.tsx'));

describe('a finished customer can open the address form', () => {
  it('no longer bounces them to the tabs', () => {
    expect(screen).not.toContain("router.replace('/(tabs)')");
  });

  it('recognises the completed case instead of refusing it', () => {
    expect(screen).toContain('const editing = statusQ.data?.complete === true');
  });

  it('still prefills, so editing starts from what they already gave us', () => {
    // The prefill must not sit behind the completed check any more.
    expect(screen).toContain('setPostalCode(status.address.postalCode');
  });
});

describe('saving an edit returns the customer, never pushes them onward', () => {
  it('goes back when editing rather than into the next onboarding step', () => {
    expect(screen).toMatch(/if \(editing\) \{[\s\S]{0,120}?router\.back\(\)/);
  });

  it('keeps the onboarding hand-off for a customer who is genuinely mid-signup', () => {
    expect(screen).toContain("pathname: '/onboarding/account'");
  });

  it('refetches card eligibility, or the card screen still asks for the postcode just saved', () => {
    /*
     * The failure this prevents is the cruellest version of the bug: the customer adds the
     * postcode, returns to New Card, and is told again that their postcode is missing.
     */
    expect(screen).toContain("queryKey: ['cards-eligibility']");
  });

  it('uses the eligibility key the card screen actually uses', () => {
    // Written as 'card-eligibility' first, which invalidates nothing.
    const createCard = codeOnly(read('artifacts/pulsepay-mobile/app/create-card.tsx'));
    expect(createCard).toContain("queryKey: ['cards-eligibility'");
  });
});

describe('the form is reachable where it actually blocks something', () => {
  it('is NOT advertised on the Services list', () => {
    /*
     * It was, briefly, and came straight back off. Everything on Services is something a customer
     * does repeatedly or on demand; supplying a postcode is a ONE-TIME correction, and a permanent
     * row for it makes a finished step look like an outstanding chore forever.
     */
    const services = read('artifacts/pulsepay-mobile/lib/homeActions.ts');
    expect(services).not.toContain("route: '/onboarding/profile'");
  });

  it('is reached from the card screen, which is where it blocks something', () => {
    /*
     * The right home for a one-time fix is the thing it is stopping. The notice names what is
     * missing and disappears once it is supplied, which a menu row cannot do.
     */
    const createCard = codeOnly(read('artifacts/pulsepay-mobile/app/create-card.tsx'));
    expect(createCard).toContain("router.push('/onboarding/profile')");
    expect(createCard).toContain('needsDetails');
  });

  it('does not call itself step 3 of 4 when editing', () => {
    // A customer who came from Services is not on step 3 of anything.
    expect(screen).toContain("editing ? 'Address and postcode' : 'About you'");
  });

  it('does not promise to continue when there is nowhere to continue to', () => {
    expect(screen).toContain("editing ? 'Save changes' : 'Save and continue'");
  });
});
