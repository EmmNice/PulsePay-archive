import { describe, expect, it } from 'vitest';
import {
  AVATAR_SEEDS,
  standardAvatarUrl,
  buildNamePayload,
  dicebearAvatarUrl,
  fullName,
  initials,
  isAllowedAvatarUrl,
  memberSinceLabel,
  validateNameDraft,
} from '../profileLogic';

describe('fullName', () => {
  it('joins the present parts and drops blanks', () => {
    expect(fullName({ firstName: 'Ada', middleName: '', lastName: 'Obi' })).toBe('Ada Obi');
    expect(fullName({ firstName: 'Ada', middleName: 'N', lastName: 'Obi' })).toBe('Ada N Obi');
  });
  it('returns a dash when nothing is set', () => {
    expect(fullName({})).toBe('—');
  });
});

describe('initials', () => {
  it('takes the first letters of first and last name', () => {
    expect(initials({ firstName: 'Ada', lastName: 'Obi' })).toBe('AO');
  });
  it('falls back to U', () => {
    expect(initials({})).toBe('U');
  });
});

describe('dicebearAvatarUrl / seeds', () => {
  it('ships the 24 shared seeds', () => {
    expect(AVATAR_SEEDS).toHaveLength(24);
  });
  it('builds an encoded dicebear url', () => {
    expect(dicebearAvatarUrl('Ada Lovelace')).toMatch(
      /^https:\/\/api\.dicebear\.com\/9\.x\/avataaars\/svg\?seed=Ada%20Lovelace&/,
    );
  });

  it('asks for a calm, natural look rather than the library defaults', () => {
    const url = dicebearAvatarUrl('Felix');
    expect(url).toContain('mouth=smile,default');
    expect(url).toContain('eyes=default,happy');
    expect(url).toContain('accessoriesProbability=0');
    // No yellow (f8d25c) or orange (fd9841) skin, no pink (f59797) hair.
    expect(url).not.toMatch(/f8d25c|fd9841|f59797/);
  });

  it('shows an avatar chosen under the old look in the new one, from its seed', () => {
    const old =
      'https://api.dicebear.com/9.x/avataaars/svg?seed=Felix&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf&radius=50';
    expect(standardAvatarUrl(old)).toBe(dicebearAvatarUrl('Felix'));
  });

  it('leaves uploaded photos and empty values alone', () => {
    expect(standardAvatarUrl('data:image/png;base64,AAA')).toBe('data:image/png;base64,AAA');
    expect(standardAvatarUrl(null)).toBeNull();
    expect(standardAvatarUrl(undefined)).toBeUndefined();
  });
});

describe('isAllowedAvatarUrl', () => {
  it('accepts data: and dicebear https urls only', () => {
    expect(isAllowedAvatarUrl('data:image/png;base64,AAA')).toBe(true);
    expect(isAllowedAvatarUrl(dicebearAvatarUrl('Felix'))).toBe(true);
    expect(isAllowedAvatarUrl('https://evil.example/x.png')).toBe(false);
    expect(isAllowedAvatarUrl('')).toBe(false);
  });
});

describe('validateNameDraft', () => {
  it('requires first and last name', () => {
    const v = validateNameDraft({ firstName: '', lastName: '' });
    expect(v.valid).toBe(false);
    expect(v.errors.firstName).toBeDefined();
    expect(v.errors.lastName).toBeDefined();
  });

  it('passes with valid names', () => {
    expect(validateNameDraft({ firstName: 'Ada', lastName: 'Obi' }).valid).toBe(true);
  });

  it('reports changed=false when the draft equals current', () => {
    const current = { firstName: 'Ada', middleName: 'N', lastName: 'Obi' };
    const v = validateNameDraft({ firstName: 'Ada', middleName: 'N', lastName: 'Obi' }, current);
    expect(v.changed).toBe(false);
  });

  it('reports changed=true when a part differs (ignoring surrounding space)', () => {
    const current = { firstName: 'Ada', middleName: '', lastName: 'Obi' };
    expect(validateNameDraft({ firstName: 'Adaeze', lastName: 'Obi' }, current).changed).toBe(true);
    expect(validateNameDraft({ firstName: '  Ada  ', lastName: 'Obi' }, current).changed).toBe(false);
  });
});

describe('buildNamePayload', () => {
  it('trims all three parts', () => {
    expect(buildNamePayload({ firstName: ' Ada ', middleName: ' N ', lastName: ' Obi ' })).toEqual({
      firstName: 'Ada',
      middleName: 'N',
      lastName: 'Obi',
    });
  });
});

describe('memberSinceLabel', () => {
  it('formats the join month', () => {
    expect(memberSinceLabel('2026-03-15T00:00:00Z')).toContain('PulsePay member since');
    expect(memberSinceLabel('2026-03-15T00:00:00Z')).toContain('2026');
  });
  it('returns null for missing or invalid dates', () => {
    expect(memberSinceLabel(undefined)).toBeNull();
    expect(memberSinceLabel('nope')).toBeNull();
  });
});
