import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { p2pQuotePath, readP2PQuote } from '../p2pFee';

const screen = readFileSync(join(import.meta.dirname, '..', '..', 'app', 'send-internal.tsx'), 'utf8');

describe('the PulsePay transfer fee is the server’s, displayed', () => {
  it('reads the quote as sent', () => {
    expect(readP2PQuote({ transferType: 'pulsepay', fee: 10, total: 1010, summary: 'This one costs ₦10.00.' }, 1000))
      .toEqual({ fee: 10, total: 1010, summary: 'This one costs ₦10.00.' });
    expect(readP2PQuote({ transferType: 'pulsepay', fee: 0, total: 1000, summary: 'Free — 4 left today.' }, 1000).fee).toBe(0);
  });

  it('a server without PulsePay pricing (bank brackets in reply) means free, never the bank fee', () => {
    expect(readP2PQuote({ fee: 50, total: 1050 } as never, 1000)).toEqual({ fee: 0, total: 1000, summary: null });
    expect(readP2PQuote(null, 1000).total).toBe(1000);
  });

  it('asks for the PulsePay type explicitly', () => {
    expect(p2pQuotePath(2500)).toBe('/api/pricing/fee-preview?type=pulsepay&amount=2500');
  });

  it('checks affordability against the total and shows the fee on the confirm sheet', () => {
    expect(screen).toContain('checkAffordability(p2pQuote.total, availableBalance)');
    expect(screen).toContain('utilityFee={p2pQuote && p2pQuote.fee > 0 ? p2pQuote.fee : undefined}');
    expect(screen).not.toMatch(/fee\s*=\s*\d|freePerDay\s*-|usedInWindow/);
  });
});
