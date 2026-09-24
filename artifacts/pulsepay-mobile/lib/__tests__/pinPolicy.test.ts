import { describe, expect, it } from 'vitest';
import { describePinWeakness, isWeakPin } from '../pinPolicy';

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

  it('says NOTHING about a year, which is no longer our call to make', () => {
    for (const pin of ['1990', '1975', '2024', '1930', '2035']) {
      expect(describePinWeakness(pin), pin).toBeNull();
      expect(isWeakPin(pin), pin).toBe(false);
    }
  });

  it('accepts a PIN with no obvious pattern', () => {
    for (const pin of ['5837', '2748', '9163', '4071']) {
      expect(isWeakPin(pin), pin).toBe(false);
      expect(describePinWeakness(pin)).toBeNull();
    }
  });

  it('says nothing about a PIN that is not four digits', () => {
    expect(describePinWeakness('123')).toBeNull();
    expect(describePinWeakness('12345')).toBeNull();
    expect(describePinWeakness('abcd')).toBeNull();
    expect(describePinWeakness('')).toBeNull();
  });
});
