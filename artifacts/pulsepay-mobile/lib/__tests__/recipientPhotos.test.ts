import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const screen = readFileSync(join(import.meta.dirname, '..', '..', 'app', 'send-internal.tsx'), 'utf8');

describe('photos of people already paid, on the PulsePay send screen', () => {
  it('come from the server, which returns them only for saved PulsePay recipients', () => {
    expect(screen).toContain("'/api/transfers/beneficiaries/photos'");
    expect(screen).toContain('enabled: recentInternal.length > 0');
  });

  it('show in the recents strip and on the confirmed recipient, with initials as the fallback', () => {
    expect(screen).toContain('photoFor(b.recipientAccountNumber)');
    expect(screen.match(/<RecipientFace/g)?.length).toBe(2);
    expect(screen).toContain('recipientInitials(b.recipientAccountName)');
  });

  it('a failed photo load never blocks a transfer', () => {
    expect(screen).toContain('retry: false');
  });
});
