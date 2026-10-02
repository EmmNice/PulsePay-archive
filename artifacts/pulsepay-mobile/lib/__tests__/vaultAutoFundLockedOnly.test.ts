import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canStartAutoFund, FLEXIBLE_AUTOFUND_COPY, toVault } from '../vaultLogic';

const screen = readFileSync(join(import.meta.dirname, '..', '..', 'app', 'vault-detail.tsx'), 'utf8');

describe('automatic funding is for locked vaults only', () => {
  it('a locked vault can start it', () => {
    expect(canStartAutoFund(toVault({ id: 1, name: 'Rent', isLocked: true, lockUntil: '2026-12-01T09:00:00Z' }))).toBe(true);
  });

  it('a flexible vault cannot, and nor can a vault that has not loaded', () => {
    expect(canStartAutoFund(toVault({ id: 2, name: 'Rent', isLocked: false, lockUntil: null }))).toBe(false);
    expect(canStartAutoFund(undefined)).toBe(false);
  });

  it('the explanation names locked vaults and says deposits still work', () => {
    expect(FLEXIBLE_AUTOFUND_COPY).toMatch(/only available on locked vaults/);
    expect(FLEXIBLE_AUTOFUND_COPY).toMatch(/deposit/i);
  });

  it('the screen gates every "Set up automatic funding" button on the rule', () => {
    const setUps = screen.split('title="Set up automatic funding"').length - 1;
    expect(setUps).toBe(2);
    expect(screen.match(/autoFundAllowed \? \(/g)?.length).toBe(2);
    expect(screen).toContain('testID="autofund-flexible-unavailable"');
  });

  it('a link from Fin does not open the setup form on a flexible vault', () => {
    expect(screen).toContain('if (!schedule && !autoFundAllowed) return;');
  });

  it('an existing schedule keeps its Pause, Edit and Cancel controls whatever the vault type', () => {
    // Schedules set up on a flexible vault before the rule are left running and manageable.
    expect(screen).toContain('testID="button-autofund-pause"');
    expect(screen).toContain('testID="button-autofund-edit"');
    expect(screen).toContain('testID="button-autofund-cancel"');
  });
});
