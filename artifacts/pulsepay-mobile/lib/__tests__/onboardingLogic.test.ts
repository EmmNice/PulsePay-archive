import { describe, expect, it } from 'vitest';
import {
  ageOn,
  isProfileComplete,
  normaliseStep,
  routeForNextAction,
  stepIndex,
  validateDateOfBirth,
  validateStreet,
} from '../onboardingLogic';

describe('step normalisation', () => {
  /*
   * PERSONAL and ADDRESS were merged into PROFILE, and the server's status endpoint
   * returns the raw column without normalising it. A customer who signed up before
   * the merge still reports the old name, and the old endpoints now answer 409, so
   * failing to fold these leaves those customers on a step with no screen.
   */
  it('folds the retired step names into PROFILE', () => {
    expect(normaliseStep('PERSONAL')).toBe('PROFILE');
    expect(normaliseStep('ADDRESS')).toBe('PROFILE');
    expect(normaliseStep('PROFILE')).toBe('PROFILE');
  });

  it('passes the current names through', () => {
    expect(normaliseStep('VERIFY')).toBe('VERIFY');
    expect(normaliseStep('COMPLETE')).toBe('COMPLETE');
  });

  it('treats anything unrecognised as the earliest step', () => {
    expect(normaliseStep(undefined)).toBe('ACCOUNT');
    expect(normaliseStep('NONSENSE')).toBe('ACCOUNT');
  });

  it('orders the steps so progress can be compared', () => {
    expect(stepIndex('ACCOUNT')).toBeLessThan(stepIndex('VERIFY'));
    expect(stepIndex('VERIFY')).toBeLessThan(stepIndex('PROFILE'));
    expect(stepIndex('PROFILE')).toBeLessThan(stepIndex('COMPLETE'));
    // A legacy value must sort as the step it became.
    expect(stepIndex('PERSONAL')).toBe(stepIndex('PROFILE'));
  });
});

describe('age', () => {
  const asOf = new Date(Date.UTC(2026, 7, 15)); // 15 August 2026

  it('does not count a birthday that has not happened yet this year', () => {
    expect(ageOn('2008-08-14', asOf)).toBe(18);
    expect(ageOn('2008-08-15', asOf)).toBe(18);
    expect(ageOn('2008-08-16', asOf)).toBe(17);
  });

  // A calendar-invalid date silently rolls over in JS Date; that must not become
  // a valid age.
  it('rejects a date the calendar does not have', () => {
    expect(ageOn('2000-02-31', asOf)).toBeNull();
    expect(ageOn('2000-13-01', asOf)).toBeNull();
  });

  it('rejects a malformed string', () => {
    expect(ageOn('15/08/2008', asOf)).toBeNull();
    expect(ageOn('', asOf)).toBeNull();
  });
});

describe('date of birth validation', () => {
  const asOf = new Date(Date.UTC(2026, 7, 15));

  /*
   * The server rejects under-18 with code DOB_INVALID, which tells the customer
   * nothing. Catching it here is the difference between a usable message and a
   * mystery.
   */
  it('explains the age requirement rather than just rejecting', () => {
    expect(validateDateOfBirth('2010-01-01', asOf)).toMatch(/at least 18/);
  });

  it('accepts an adult date of birth', () => {
    expect(validateDateOfBirth('1990-05-20', asOf)).toBeNull();
    expect(validateDateOfBirth('2008-08-15', asOf)).toBeNull();
  });

  it('rejects an empty, malformed, impossible or future date', () => {
    expect(validateDateOfBirth('', asOf)).toMatch(/Enter your date of birth/);
    expect(validateDateOfBirth('20-05-1990', asOf)).toMatch(/YYYY-MM-DD/);
    expect(validateDateOfBirth('1990-02-31', asOf)).toMatch(/does not exist/);
    expect(validateDateOfBirth('2030-01-01', asOf)).toMatch(/future/);
  });

  it('rejects an implausibly old date', () => {
    expect(validateDateOfBirth('1850-01-01', asOf)).toMatch(/Check your date/);
  });
});

describe('street validation', () => {
  it('mirrors the server minimum of five characters', () => {
    expect(validateStreet('12 Awolowo Road')).toBeNull();
    expect(validateStreet('12 A')).toMatch(/full street address/);
    expect(validateStreet('   ')).toMatch(/Enter your street address/);
  });
});

describe('profile completeness', () => {
  const valid = {
    dateOfBirth: '1990-05-20',
    gender: 'male',
    street: '12 Awolowo Road',
    state: 'Lagos',
    lga: 'Ikeja',
  };

  it('accepts a fully filled form', () => {
    expect(isProfileComplete(valid)).toBe(true);
  });

  // City is optional server-side; requiring it would block customers whose
  // address has no city line.
  it('does not require a city', () => {
    expect(isProfileComplete({ ...valid })).toBe(true);
  });

  it('requires each mandatory field', () => {
    expect(isProfileComplete({ ...valid, gender: '' })).toBe(false);
    expect(isProfileComplete({ ...valid, state: '' })).toBe(false);
    expect(isProfileComplete({ ...valid, lga: '' })).toBe(false);
    expect(isProfileComplete({ ...valid, street: 'abc' })).toBe(false);
    expect(isProfileComplete({ ...valid, dateOfBirth: '2015-01-01' })).toBe(false);
  });
});

describe('next-action routing', () => {
  /*
   * The server computes the priority order between these; this only maps its answer
   * to a route. Recomputing the decision client-side is how the two drift.
   */
  it('maps each server action to its screen', () => {
    expect(routeForNextAction('COMPLETE_ONBOARDING')).toBe('/onboarding/profile');
    expect(routeForNextAction('VERIFY_IDENTITY')).toBe('/kyc');
    expect(routeForNextAction('GENERATE_ACCOUNT')).toBe('/onboarding/account');
    expect(routeForNextAction('RETRY_PROVISIONING')).toBe('/onboarding/account');
  });

  it('returns nothing to do when the server says so', () => {
    expect(routeForNextAction('NOTHING')).toBeNull();
  });
});
