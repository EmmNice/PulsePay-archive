import { describe, expect, it } from 'vitest';
import {
  AVATAR_SEEDS,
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
    expect(dicebearAvatarUrl('Ada Lovelace')).toBe(
      'https://api.dicebear.com/9.x/avataaars/svg?seed=Ada%20Lovelace&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf&radius=50',
    );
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
