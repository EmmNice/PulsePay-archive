import { describe, it, expect } from 'vitest';
import { panGroups } from '../cardPan';

describe('panGroups', () => {
  it('splits a 16-digit PAN into four blocks of four', () => {
    expect(panGroups('4242424242424242')).toEqual(['4242', '4242', '4242', '4242']);
  });

  it('ignores whatever spacing the value arrived with', () => {
    expect(panGroups('4242 4242 4242 4242')).toEqual(['4242', '4242', '4242', '4242']);
    expect(panGroups('••••  ••••  ••••  5647')).toEqual(['••••', '••••', '••••', '5647']);
  });

  it('groups a masked number that is 16 characters of mixed dots and digits', () => {
    expect(panGroups('••••••••••••5647')).toEqual(['••••', '••••', '••••', '5647']);
    expect(panGroups('424242******4242')).toEqual(['4242', '42**', '****', '4242']);
  });

  it('refuses anything that is not sixteen characters', () => {
    expect(panGroups('378282246310005')).toBeNull();
    expect(panGroups('4242424242424242424')).toBeNull();
    expect(panGroups('4242')).toBeNull();
  });

  it('refuses empty and missing input rather than returning empty blocks', () => {
    expect(panGroups('')).toBeNull();
    expect(panGroups('   ')).toBeNull();
    expect(panGroups(null)).toBeNull();
    expect(panGroups(undefined)).toBeNull();
  });

  it('loses no characters and invents none', () => {
    const pan = '5061234567890123';
    expect(panGroups(pan)!.join('')).toBe(pan);
  });
});
