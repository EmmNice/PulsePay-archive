import { describe, expect, it } from 'vitest';
import { describePinWeakness, isWeakPin } from '../pinPolicy';

/**
 * The backend's only PIN rule is `/^\d{4}$/` — there is no weak-PIN check server
 * side at all. These warnings are the only thing standing between a customer and
 * `0000` on the credential that authorises every payment they make.
 */

describe('weak PIN detection', () => {
  it('flags four identical digits', () => {
    for (const pin of ['0000', '1111', '9999']) {
      expect(isWeakPin(pin), pin).toBe(true);
      expect(describePinWeakness(pin)).toMatch(/same digit/);
    }
  });

  it('flags ascending and descending runs', () => {
    expect(describePinWeakness('1234')).toMatch(/in a row/);
    expect(describePinWeakness('4321')).toMatch(/in a row/);
    expect(describePinWeakness('0123')).toMatch(/in a row/);
    expect(describePinWeakness('9876')).toMatch(/in a row/);
  });

  it('flags a repeated pair, which neither other rule catches', () => {
    expect(describePinWeakness('1212')).toMatch(/repeating pattern/);
    expect(describePinWeakness('8989')).toMatch(/repeating pattern/);
  });

  /*
   * Birth years matter more here than in a generic product: the customer's date of
   * birth is on file from their BVN check, so it is not a secret from anyone who
   * has compromised an account or seen an ID.
   */
  it('flags plausible birth years', () => {
    expect(describePinWeakness('1990')).toMatch(/year/);
    expect(describePinWeakness('1975')).toMatch(/year/);
    expect(describePinWeakness('2024')).toMatch(/year/);
  });

  it('accepts a PIN with no obvious pattern', () => {
    for (const pin of ['5837', '2748', '9163', '4071']) {
      expect(isWeakPin(pin), pin).toBe(false);
      expect(describePinWeakness(pin)).toBeNull();
    }
  });

  // Length is the server's job; this module only comments on shape.
  it('says nothing about a PIN that is not four digits', () => {
    expect(describePinWeakness('123')).toBeNull();
    expect(describePinWeakness('12345')).toBeNull();
    expect(describePinWeakness('abcd')).toBeNull();
    expect(describePinWeakness('')).toBeNull();
  });
});
