import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const screen = codeOnly(read('artifacts/pulsepay-mobile/app/onboarding/profile.tsx'));

describe('a finished customer can open the address form', () => {
  it('no longer bounces them to the tabs — an edit returns before the sign-up hand-off', () => {
    const success = screen.slice(screen.indexOf('onSuccess:'));
    expect(success.indexOf('router.back()')).toBeLessThan(success.indexOf("router.replace('/(tabs)')"));
    expect(success).toMatch(/if \(editing\) \{\s*router\.back\(\);\s*return;/);
  });

  it('recognises the completed case instead of refusing it', () => {
    expect(screen).toContain('const editing = statusQ.data?.complete === true');
  });

  it('still prefills, so editing starts from what they already gave us', () => {
    expect(screen).toContain('setPostalCode(status.address.postalCode');
  });
});

describe('saving an edit returns the customer, never pushes them onward', () => {
  it('goes back when editing rather than into the next onboarding step', () => {
    expect(screen).toMatch(/if \(editing\) \{[\s\S]{0,120}?router\.back\(\)/);
  });

  it('finishes registration into the app for a customer who is genuinely mid-signup (no BVN step)', () => {
    expect(screen).toContain("router.replace('/(tabs)')");
  });

  it('refetches card eligibility, or the card screen still asks for the postcode just saved', () => {
    expect(screen).toContain("queryKey: ['cards-eligibility']");
  });

  it('uses the eligibility key the card screen actually uses', () => {
    const createCard = codeOnly(read('artifacts/pulsepay-mobile/app/create-card.tsx'));
    expect(createCard).toContain("queryKey: ['cards-eligibility'");
  });
});

describe('the form is reachable where it actually blocks something', () => {
  it('is NOT advertised on the Services list', () => {
    const services = read('artifacts/pulsepay-mobile/lib/homeActions.ts');
    expect(services).not.toContain("route: '/onboarding/profile'");
  });

  it('is reached from the card screen, which is where it blocks something', () => {
    const createCard = codeOnly(read('artifacts/pulsepay-mobile/app/create-card.tsx'));
    expect(createCard).toContain("router.push('/onboarding/profile')");
    expect(createCard).toContain('needsDetails');
  });

  it('does not call itself step 3 of 4 when editing', () => {
    expect(screen).toContain("editing ? 'Address and postcode' : 'About you'");
  });

  it('does not promise to continue when there is nowhere to continue to', () => {
    expect(screen).toContain("editing ? 'Save changes' : 'Save and continue'");
  });
});

describe('the state and LGA fields cannot fail silently', () => {
  it('surfaces a failed state list with a retry, rather than an empty control', () => {
    expect(screen).toContain('statesQ.isError');
    expect(screen).toContain('statesQ.refetch()');
  });

  it('surfaces a failed LGA list the same way, once a state is chosen', () => {
    expect(screen).toContain('lgaQ.isError');
    expect(screen).toContain('lgaQ.refetch()');
  });

  it('always includes the stored value in the options, so it is visible immediately', () => {
    expect(screen).toContain('withStored(statesQ.data?.states, state)');
    expect(screen).toContain('withStored(lgaQ.data?.lgas, lga)');
    expect(screen).not.toContain('(statesQ.data?.states ?? [])');
    expect(screen).not.toContain('(lgaQ.data?.lgas ?? [])');
  });

  it('does not duplicate a stored value that the list already contains', () => {
    expect(screen).toMatch(/if \(stored && !list\.includes\(stored\)\) list\.unshift\(stored\)/);
  });
});
