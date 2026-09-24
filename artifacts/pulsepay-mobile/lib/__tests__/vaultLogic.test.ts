import { describe, expect, it } from 'vitest';
import { toVault, toVaults, vaultProgress, vaultStatus, type RawVault } from '../vaultLogic';

const raw = (over: Partial<RawVault> = {}): RawVault => ({
  id: 1,
  name: 'tent',
  savedAmount: '1500.00',
  targetAmount: '5000.00',
  ...over,
});

describe('mapping the API row to what the screens render', () => {
  it('reads the money out of savedAmount/targetAmount', () => {
    const v = toVault(raw());
    expect(v.balance).toBe(1500);
    expect(v.target).toBe(5000);
  });

  it('parses numeric strings, which is how they actually arrive', () => {
    const v = toVault(raw({ savedAmount: '250.75', targetAmount: '1000' }));
    expect(v.balance).toBeCloseTo(250.75);
    expect(v.target).toBe(1000);
  });

  it('accepts numbers too, in case a caller has already parsed', () => {
    const v = toVault(raw({ savedAmount: 300, targetAmount: 900 }));
    expect(v.balance).toBe(300);
    expect(v.target).toBe(900);
  });

  it('never yields NaN — an unwritten column becomes 0, not "₦NaN"', () => {
    for (const bad of [null, undefined, '', 'not-a-number'] as const) {
      const v = toVault(raw({ savedAmount: bad, targetAmount: bad }));
      expect(Number.isFinite(v.balance), String(bad)).toBe(true);
      expect(v.balance).toBe(0);
      expect(v.target).toBe(0);
    }
  });

  it('prefers already-correct field names, so a server rename cannot regress this', () => {
    const v = toVault(raw({ balance: 42, target: 99, savedAmount: null, targetAmount: null }));
    expect(v.balance).toBe(42);
    expect(v.target).toBe(99);
  });

  it('keeps the name and id', () => {
    const v = toVault(raw({ id: 7, name: 'School fees' }));
    expect(v.id).toBe(7);
    expect(v.name).toBe('School Fees');
  });
});

describe('status is derived, because the row carries three booleans', () => {
  it('broken wins over completed — it decides what the customer can still do', () => {
    expect(vaultStatus({ isBroken: true, isCompleted: true, isLocked: true })).toBe('broken');
  });

  it('reports completed, locked and active', () => {
    expect(vaultStatus({ isCompleted: true })).toBe('completed');
    expect(vaultStatus({ isLocked: true })).toBe('locked');
    expect(vaultStatus({})).toBe('active');
  });
});

describe('a list payload', () => {
  it('maps every row', () => {
    const list = toVaults([raw({ id: 1 }), raw({ id: 2, savedAmount: '10' })]);
    expect(list).toHaveLength(2);
    expect(list[1]!.balance).toBe(10);
  });

  it('tolerates a non-array rather than throwing', () => {
    for (const bad of [null, undefined, {}, 'nope']) {
      expect(toVaults(bad)).toEqual([]);
    }
  });
});

describe('progress', () => {
  it('is a clamped percentage', () => {
    expect(vaultProgress({ balance: 500, target: 1000 })).toBe(50);
  });

  it('does not divide by zero — a ₦0 target is 0%, never Infinity', () => {
    expect(vaultProgress({ balance: 100, target: 0 })).toBe(0);
  });

  it('caps at 100 when saved exceeds target', () => {
    expect(vaultProgress({ balance: 1430, target: 1000 })).toBe(100);
  });
});
