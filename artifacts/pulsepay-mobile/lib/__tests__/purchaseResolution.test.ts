import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  describePurchaseOutcome,
  describeResolvedOutcome,
  isTerminalLedgerStatus,
} from '../purchaseOutcome';

const WHAT = 'DStv Compact for smartcard 1234567890';

describe('resolution reads the ledger, never the provider vocabulary', () => {
  it('reports a completed ledger row as delivered', () => {
    const out = describeResolvedOutcome(WHAT, 'completed')!;
    expect(out.delivered).toBe(true);
    expect(out.tone).toBe('success');
  });

  it.each(['refunded', 'failed'])('reports a %s ledger row as not completed, never as success', (status) => {
    const out = describeResolvedOutcome(WHAT, status)!;
    expect(out.delivered).toBe(false);
    expect(out.body).toContain('refunded in full');
  });

  it('returns null while the row is still processing, so the screen keeps waiting', () => {
    expect(describeResolvedOutcome(WHAT, 'processing')).toBeNull();
  });

  it.each([null, undefined, '', 'something new'])(
    'returns null for %p rather than guessing',
    (status) => {
      expect(describeResolvedOutcome(WHAT, status as string | null | undefined)).toBeNull();
    },
  );

  it('is NOT confused by a provider verdict that reads like a success', () => {
    for (const verdict of [
      'TRANSACTION SUCCESSFUL',
      'delivered',
      'PAY declined: FAILED',
      'TOPUP requery returned FAILED',
      'no eligible provider',
    ]) {
      expect(describeResolvedOutcome(WHAT, verdict)).toBeNull();
    }
  });

  it('names the purchase in the resolved copy, not "your transaction"', () => {
    expect(describeResolvedOutcome(WHAT, 'completed')!.body).toContain(WHAT);
    expect(describeResolvedOutcome(WHAT, 'refunded')!.body).toContain(WHAT);
  });

  it('agrees with describePurchaseOutcome about what a delivered purchase looks like', () => {
    const fromResponse = describePurchaseOutcome(
      { status: 'completed', providerStatus: 'delivered' },
      WHAT,
    );
    const fromPoll = describeResolvedOutcome(WHAT, 'completed')!;
    expect(fromPoll).toEqual(fromResponse);
  });

  it('agrees with describePurchaseOutcome about what a refunded purchase looks like', () => {
    const fromResponse = describePurchaseOutcome(
      { status: 'refunded', providerStatus: 'pending' },
      WHAT,
    );
    const fromPoll = describeResolvedOutcome(WHAT, 'refunded')!;
    expect(fromPoll).toEqual(fromResponse);
  });
});

describe('isTerminalLedgerStatus', () => {
  it.each(['completed', 'refunded', 'failed', 'COMPLETED', 'Refunded'])('%s is terminal', (s) => {
    expect(isTerminalLedgerStatus(s)).toBe(true);
  });

  it('processing is NOT terminal — it is the only reason to poll', () => {
    expect(isTerminalLedgerStatus('processing')).toBe(false);
  });

  it.each([null, undefined, ''])('treats %p as not terminal, so a missing status still polls', (s) => {
    expect(isTerminalLedgerStatus(s as string | null | undefined)).toBe(false);
  });
});

describe('the outcome carries what was bought, so a resolution can re-describe it', () => {
  it('is populated on every branch describePurchaseOutcome can return', () => {
    for (const response of [
      { status: 'completed', providerStatus: 'delivered' },
      { status: 'processing', providerStatus: 'pending' },
      { status: 'refunded', providerStatus: 'pending' },
      {},
    ]) {
      expect(describePurchaseOutcome(response, WHAT).what).toBe(WHAT);
    }
  });
});

describe('PurchaseResult polls, and polls the right thing', () => {
  const SRC = readFileSync(join(import.meta.dirname, '..', '..', 'components', 'PurchaseResult.tsx'), 'utf8');
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');

  it('polls the single-transaction endpoint', () => {
    expect(CODE).toContain('/api/transactions/');
  });

  it('resolves through describeResolvedOutcome and not describePurchaseOutcome', () => {
    expect(CODE).toContain('describeResolvedOutcome(');
    expect(CODE).not.toContain('describePurchaseOutcome(');
  });

  it('stops polling once the ledger is terminal', () => {
    expect(CODE).toMatch(/isTerminalLedgerStatus\([^)]*\)\)\s*return false/);
  });

  it('caps the number of polls, so an open screen cannot poll for ever', () => {
    expect(CODE).toMatch(/dataUpdateCount >= RESOLUTION_POLL_LIMIT.*return false/s);
  });

  it('does not poll a purchase that is already resolved', () => {
    expect(CODE).toMatch(/!outcome\.delivered/);
    expect(CODE).toMatch(/!isTerminalLedgerStatus\(transaction\?\.status\)/);
    expect(CODE).toMatch(/enabled: unresolved/);
  });

  it('renders the resolved outcome rather than the original one', () => {
    expect(CODE).toMatch(/title=\{shown\.title\}/);
    expect(CODE).toMatch(/subtitle=\{shown\.body\}/);
    expect(CODE).toMatch(/shown\.tone === 'success'/);
    expect(CODE).toMatch(/shown\.showHistoryHint/);
    expect(CODE).not.toMatch(/title=\{outcome\.title\}/);
    expect(CODE).not.toMatch(/outcome\.showHistoryHint/);
  });

  it('refreshes the wallet when a resolution moves money', () => {
    expect(CODE).toMatch(/invalidateQueries\(\{ queryKey: \['wallet'\] \}\)/);
    expect(CODE).toMatch(/invalidateQueries\(\{ queryKey: \['transactions'\] \}\)/);
  });
});
