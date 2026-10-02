import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lockTermsLine, toVault } from '../vaultLogic';

const now = new Date('2026-10-02T09:00:00Z');

describe('the vault says whether withdrawing early costs anything', () => {
  it('locked and before the date: the 2.5% is stated', () => {
    const line = lockTermsLine({ isLocked: true, lockUntil: '2026-11-01T09:00:00Z' }, now);
    expect(line.tone).toBe('locked');
    expect(line.text).toContain('2.5%');
  });

  it('flexible (the default): no penalty, said plainly', () => {
    expect(lockTermsLine({ isLocked: false, lockUntil: null }, now).text).toContain('Flexible vault');
  });

  it('a lock that has ended: no penalty', () => {
    expect(lockTermsLine({ isLocked: true, lockUntil: '2026-09-01T09:00:00Z' }, now).text).toContain('lock has ended');
  });

  it('carries the server lock fields onto the vault', () => {
    expect(toVault({ id: 1, name: 'Rent', isLocked: true, lockUntil: '2026-11-01T09:00:00Z' })).toMatchObject({
      isLocked: true,
      lockUntil: '2026-11-01T09:00:00Z',
    });
  });

  it('the screen shows the terms, and the withdraw quote names why there is no penalty', () => {
    const screen = readFileSync(join(import.meta.dirname, '..', '..', 'app', 'vault-detail.tsx'), 'utf8');
    expect(screen).toContain('testID="vault-lock-terms"');
    expect(screen).toContain("'No penalty — flexible vault'");
    expect(screen).toContain('formatNaira(quote.penalty)');
  });
});
