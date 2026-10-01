import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const screen = readFileSync(join(import.meta.dirname, '..', '..', 'app', 'vault-detail.tsx'), 'utf8');

describe('a vault being withdrawn, or already withdrawn', () => {
  it('is judged on the server state, not the "withdrawing" relabel', () => {
    expect(screen).toContain("const emptied = vaultQ.data?.status === 'broken' || !!pending;");
  });

  it('drops the Saved / Target / red Remaining card', () => {
    expect(screen).toContain('{!emptied ? (\n            <View style={[styles.statsCard');
  });

  it('shows funding history without offering to set up automatic funding', () => {
    const at = screen.indexOf('function EmptiedVaultFunding');
    const fn = screen.slice(at, screen.indexOf('\n}\n', at));
    expect(screen).toContain('{emptied ? (\n              <EmptiedVaultFunding');
    expect(fn).not.toContain('Set up automatic funding');
    expect(fn).toContain('Cancel the withdrawal and it starts again.');
    expect(fn).toContain('funded.slice(0, 3)');
  });
});
