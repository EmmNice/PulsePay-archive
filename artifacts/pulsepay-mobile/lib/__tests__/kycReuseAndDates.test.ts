/*
 * Enter once, reuse everywhere; and dates are picked, not typed.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  identityOnFile,
  localPhoneNumber,
  normaliseGender,
  splitStreetAddress,
  tier2AddressOnFile,
} from '../kycPrefill';
import {
  clampDate,
  dayOptions,
  daysInMonth,
  formatLongDate,
  initialPickerDate,
  monthOptions,
  parseIsoDate,
  toIsoDate,
  yearOptions,
} from '../datePicker';

const read = (...parts: string[]) => readFileSync(join(import.meta.dirname, '..', '..', ...parts), 'utf8');

describe('registration details are reused, not re-asked', () => {
  it('reads the date of birth and gender already on file', () => {
    expect(identityOnFile({ dateOfBirth: '2003-12-02', gender: 'Male' })).toEqual({
      dateOfBirth: '2003-12-02',
      gender: 'male',
      complete: true,
    });
    expect(identityOnFile({ dateOfBirth: '02/12/2003', gender: 'f' }).dateOfBirth).toBe('2003-12-02');
    expect(identityOnFile({ dateOfBirth: null, gender: 'male' }).complete).toBe(false);
    expect(identityOnFile(null).complete).toBe(false);
  });

  it('normalises gender spellings', () => {
    expect(normaliseGender('FEMALE')).toBe('female');
    expect(normaliseGender('x')).toBe('');
  });

  it('shows the signup phone in the local form people know their BVN line by', () => {
    expect(localPhoneNumber('+2348155888235')).toBe('08155888235');
    expect(localPhoneNumber('2348155888235')).toBe('08155888235');
    expect(localPhoneNumber('08155888235')).toBe('08155888235');
    expect(localPhoneNumber(undefined)).toBe('');
  });

  it('splits a street line into house number and street name for Tier 2', () => {
    expect(splitStreetAddress('12B Allen Avenue')).toEqual({ houseNumber: '12B', streetName: 'Allen Avenue' });
    expect(splitStreetAddress('No. 5, Okpara Road')).toEqual({ houseNumber: '5', streetName: 'Okpara Road' });
    expect(splitStreetAddress('Maybenote')).toEqual({ houseNumber: '', streetName: 'Maybenote' });
    expect(splitStreetAddress('')).toEqual({ houseNumber: '', streetName: '' });
  });

  it('carries the canonical saved street into Tier 2 without duplicating the composed address', () => {
    expect(
      tier2AddressOnFile({
        streetAddress: '14 Adeola Odeku Street',
        address: '14 Adeola Odeku Street, Victoria Island, Eti-Osa, Lagos',
        city: 'Victoria Island',
        state: 'Lagos',
        lga: 'Eti-Osa',
        postalCode: '101241',
      }),
    ).toEqual({
      houseNumber: '14',
      streetName: 'Adeola Odeku Street',
      city: 'Victoria Island',
      state: 'Lagos',
      lga: 'Eti-Osa',
      postalCode: '101241',
      placeOfBirth: '',
    });
    expect(
      tier2AddressOnFile({
        address: '14 Adeola Odeku Street, Victoria Island, Eti-Osa, Lagos',
        city: 'Victoria Island',
        state: 'Lagos',
        lga: 'Eti-Osa',
        postalCode: '101241',
      }).streetName,
    ).toBe('Adeola Odeku Street');
  });

  it('the BVN screen no longer asks for what registration holds', () => {
    const bvn = read('app', 'kyc', 'bvn.tsx');
    expect(bvn).toContain('identityOnFile(user)');
    expect(bvn).toContain('From your registration');
    expect(bvn).toContain('...(askIdentity ? { dateOfBirth: dob } : {})');
    expect(bvn).toContain('localPhoneNumber(user?.phone)');
  });

  it('keeps registration address values in the Tier 2 payload but hides their completed inputs', () => {
    const tier2 = read('app', 'kyc', 'identity.tsx');
    expect(tier2).toContain('tier2AddressOnFile(user)');
    expect(tier2).toContain('streetName: onFile.streetName');
    expect(tier2).toContain('localGovernment: onFile.lga');
    for (const field of ['houseNumber', 'streetName', 'city', 'state', 'lga', 'postalCode']) {
      expect(tier2).toContain(`!onFile.${field}`);
    }
    expect(tier2).toContain('documents: buildTier2Documents(draft)');
  });
});

describe('the selfie step is honest about what it replaces', () => {
  const bvn = read('app', 'kyc', 'bvn.tsx');

  it('no longer calls verification "optional"', () => {
    expect(bvn).not.toContain('Optional. With a selfie');
    expect(bvn).toContain('you must enter it to finish');
  });

  it('shows success only when the server says the tier was granted', () => {
    expect(bvn).toContain("data.success === true && typeof data.kycTier === 'number' && data.kycTier >= 1");
  });
});

describe('date picker arithmetic', () => {
  const min = { year: 1906, month: 9, day: 27 };
  const max = { year: 2008, month: 9, day: 27 };

  it('rejects impossible dates rather than rolling them over', () => {
    expect(parseIsoDate('2003-02-30')).toBeNull();
    expect(parseIsoDate('2004-02-29')).toEqual({ year: 2004, month: 2, day: 29 });
    expect(parseIsoDate('2003-12-2')).toBeNull();
  });

  it('round-trips ISO', () => {
    expect(toIsoDate({ year: 2003, month: 12, day: 2 })).toBe('2003-12-02');
  });

  it('knows month lengths', () => {
    expect(daysInMonth(2023, 2)).toBe(28);
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2024, 4)).toBe(30);
  });

  it('snaps 31 January to the end of February, and into the bounds', () => {
    expect(clampDate({ year: 2001, month: 2, day: 31 }, min, max)).toEqual({ year: 2001, month: 2, day: 28 });
    expect(clampDate({ year: 2010, month: 1, day: 1 }, min, max)).toEqual(max);
    expect(clampDate({ year: 1900, month: 1, day: 1 }, min, max)).toEqual(min);
  });

  it('offers only allowed years, months and days', () => {
    const years = yearOptions(min, max);
    expect(years[0]).toBe(2008);
    expect(years[years.length - 1]).toBe(1906);
    expect(monthOptions(2008, min, max)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(monthOptions(1906, min, max)).toEqual([9, 10, 11, 12]);
    expect(dayOptions(2008, 9, min, max).at(-1)).toBe(27);
  });

  it('formats for people', () => {
    expect(formatLongDate('2003-12-02')).toBe('2 December 2003');
    expect(formatLongDate('garbage')).toBe('');
  });

  it('opens on the chosen date, or a sensible default inside the bounds', () => {
    expect(initialPickerDate('2003-12-02', min, max)).toEqual({ year: 2003, month: 12, day: 2 });
    expect(initialPickerDate('', min, max)).toEqual({ year: 2008, month: 1, day: 1 });
  });

  it('every date field that used to be typed is now a picker', () => {
    for (const screen of [['app', 'onboarding', 'profile.tsx'], ['app', 'kyc', 'bvn.tsx'], ['app', 'kyc', 'identity.tsx']]) {
      const src = read(...screen);
      expect(src, screen.join('/')).toContain('<DatePickerField');
      expect(src, screen.join('/')).not.toContain('placeholder="YYYY-MM-DD"');
      expect(src, screen.join('/')).not.toContain('DATE_INPUT_PLACEHOLDER');
    }
  });

  it('the picker is plain JavaScript, so it ships over the air', () => {
    const pkg = read('package.json');
    expect(pkg).not.toContain('datetimepicker');
    expect(read('components', 'DatePickerField.tsx')).not.toMatch(/from '@react-native-community/);
  });
});
