import { describe, expect, it } from 'vitest';

import {
  SESSION_COOKIE_NAMES,
  extractSessionCookie,
  isKnownSessionCookie,
  mayPersistSessionCookie,
} from '../sessionCookie';

describe('extracting the session cookie', () => {
  it('finds the name the server actually issues', () => {
    const header =
      'pulse_user_session=s%3AabC123.xYz; Path=/; Expires=Thu, 27 Aug 2026 04:00:00 GMT; HttpOnly; Secure; SameSite=None';
    expect(extractSessionCookie(header)).toBe('pulse_user_session=s%3AabC123.xYz');
  });

  it('still accepts the pre-rename name, for an older deployment', () => {
    const header = 'connect.sid=s%3Aold.value; Path=/; HttpOnly';
    expect(extractSessionCookie(header)).toBe('connect.sid=s%3Aold.value');
  });

  it('does not swallow the cookie attributes', () => {
    const value = extractSessionCookie('pulse_user_session=abc; Path=/; HttpOnly; Secure');
    expect(value).toBe('pulse_user_session=abc');
    expect(value).not.toContain('Path');
    expect(value).not.toContain('HttpOnly');
  });

  it('handles several cookies joined into one header, as React Native does', () => {
    const header =
      'pulse_admin_session=admin.value; Path=/api/admin; HttpOnly, pulse_user_session=user.value; Path=/; HttpOnly';
    expect(extractSessionCookie(header)).toBe('pulse_user_session=user.value');
  });

  it('does not mistake the admin cookie for the customer session', () => {
    const header = 'pulse_admin_session=admin.value; Path=/api/admin; HttpOnly';
    expect(extractSessionCookie(header)).toBeNull();
  });

  it('prefers the current name when a deploy re-issues both', () => {
    const header = 'connect.sid=legacy.value, pulse_user_session=current.value';
    expect(extractSessionCookie(header)).toBe('pulse_user_session=current.value');
  });

  it('is not fooled by a name that merely ends with a known one', () => {
    expect(extractSessionCookie('not_pulse_user_session=nope; Path=/')).toBeNull();
  });

  it('treats the dot in connect.sid as a literal', () => {
    expect(extractSessionCookie('connectXsid=nope; Path=/')).toBeNull();
  });

  it('returns null for an absent, empty or junk header', () => {
    expect(extractSessionCookie(null)).toBeNull();
    expect(extractSessionCookie(undefined)).toBeNull();
    expect(extractSessionCookie('')).toBeNull();
    expect(extractSessionCookie('Path=/; HttpOnly')).toBeNull();
  });
});

describe('recognising a stored cookie', () => {
  it('accepts every name the client knows how to send', () => {
    for (const name of SESSION_COOKIE_NAMES) {
      expect(isKnownSessionCookie(`${name}=value`)).toBe(true);
    }
  });

  it('rejects an empty or unknown stored value', () => {
    expect(isKnownSessionCookie(null)).toBe(false);
    expect(isKnownSessionCookie('')).toBe(false);
    expect(isKnownSessionCookie('sid=value')).toBe(false);
    expect(isKnownSessionCookie('pulse_admin_session=value')).toBe(false);
  });
});

describe('rolling cookie principal binding', () => {
  it('rejects a late A cookie response after the current session becomes B', () => {
    expect(mayPersistSessionCookie('pulse_user_session=A', 'pulse_user_session=B')).toBe(false);
  });

  it('accepts only a response issued under the currently held session', () => {
    expect(mayPersistSessionCookie('pulse_user_session=A', 'pulse_user_session=A')).toBe(true);
    expect(mayPersistSessionCookie(null, null)).toBe(true);
    expect(mayPersistSessionCookie('pulse_user_session=A', null)).toBe(false);
  });
});
