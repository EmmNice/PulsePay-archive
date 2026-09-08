/**
 * A pending purchase has to RESOLVE on screen, and the field it resolves from is a trap.
 *
 * ## The finding
 *
 * `PurchaseResult` rendered once, from the purchase response, and never asked again. A vend the
 * provider had merely accepted therefore said "Transaction in progress" for as long as the
 * customer looked at it — including after it had failed and been auto-refunded. Two DStv payments
 * did exactly that on 2026-09-08: the screen never changed, and the customer's only signal was
 * money reappearing in their balance later.
 *
 * ## The trap these tests exist to pin
 *
 * `providerStatus` means two different things depending on which endpoint answered:
 *
 *   `POST /api/cable/pay`       → `"delivered" | "pending"`, SYNTHESISED by the route and spread
 *                                 over the row so the real column value is overwritten.
 *   `GET /api/transactions/:id` → the provider's own words, straight from `provider_status`:
 *                                 "TRANSACTION SUCCESSFUL", "PAY declined: FAILED", or null.
 *
 * Same key, same casing, incompatible vocabularies, both `string`. Resolving a polled row with
 * `describePurchaseOutcome` would compare "TRANSACTION SUCCESSFUL" against `'delivered'`, miss,
 * and report a delivered vend as permanently in progress — with no type error and no test failure
 * unless something asserts it. That is what the first group below is for.
 */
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
    /*
     * Null rather than a pending outcome: the caller has to be able to tell "resolved, here is the
     * answer" from "not resolved, leave the screen alone". Returning a pending outcome for both
     * would make an unresolved poll indistinguishable from a resolved one that happens to be
     * pending, and the screen would flicker between two identical descriptions.
     */
    expect(describeResolvedOutcome(WHAT, 'processing')).toBeNull();
  });

  it.each([null, undefined, '', 'something new'])(
    'returns null for %p rather than guessing',
    (status) => {
      expect(describeResolvedOutcome(WHAT, status as string | null | undefined)).toBeNull();
    },
  );

  it('is NOT confused by a provider verdict that reads like a success', () => {
    /*
     * THE TRAP, asserted directly. These are real `provider_status` values the polled endpoint
     * returns. Passed as a LEDGER status they must all resolve to nothing, because none of them is
     * one — a function that accepted "TRANSACTION SUCCESSFUL" here would be reading the wrong
     * column and would eventually mark a refunded bill as delivered.
     */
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
    /*
     * Compares the two implementations rather than checking each in isolation. They build the same
     * screen from different inputs, and HANDOVER.md records three defects that shipped because two
     * code paths were asserted separately instead of against each other.
     */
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
    /*
     * Under-claiming in the safe direction: an older server build or a dropped field must lead to
     * one more question, not to a screen that stops asking.
     */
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

// ── The screen wiring ────────────────────────────────────────────────────────

describe('PurchaseResult polls, and polls the right thing', () => {
  const SRC = readFileSync(join(import.meta.dirname, '..', '..', 'components', 'PurchaseResult.tsx'), 'utf8');
  /** Comments describe the trap at length; the assertions below are about the code. */
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');

  it('polls the single-transaction endpoint', () => {
    expect(CODE).toContain('/api/transactions/');
  });

  it('resolves through describeResolvedOutcome and not describePurchaseOutcome', () => {
    /*
     * The one substitution that would reintroduce the bug. `describePurchaseOutcome` on a polled
     * row reads the provider's words as if they were a delivery verdict.
     */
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
    /*
     * A delivered vend has nothing to wait for and a refunded row has already been described
     * correctly. Polling either can only confirm what is on screen, at the cost of a request per
     * customer per purchase.
     */
    expect(CODE).toMatch(/!outcome\.delivered/);
    expect(CODE).toMatch(/!isTerminalLedgerStatus\(transaction\?\.status\)/);
    expect(CODE).toMatch(/enabled: unresolved/);
  });

  it('renders the resolved outcome rather than the original one', () => {
    /*
     * The whole change is worthless if the screen still draws `outcome`. Every visible field must
     * come from `shown`, so a resolution actually reaches the customer's eyes.
     */
    expect(CODE).toMatch(/title=\{shown\.title\}/);
    expect(CODE).toMatch(/subtitle=\{shown\.body\}/);
    expect(CODE).toMatch(/shown\.tone === 'success'/);
    expect(CODE).toMatch(/shown\.showHistoryHint/);
    // And no visible field is still read off the unresolved outcome.
    expect(CODE).not.toMatch(/title=\{outcome\.title\}/);
    expect(CODE).not.toMatch(/outcome\.showHistoryHint/);
  });

  it('refreshes the wallet when a resolution moves money', () => {
    /*
     * A refund credits the wallet. Without an invalidation the customer reads "refunded in full"
     * here and then sees the pre-refund balance on the dashboard they return to, which reads as the
     * refund not having happened.
     */
    expect(CODE).toMatch(/invalidateQueries\(\{ queryKey: \['wallet'\] \}\)/);
    expect(CODE).toMatch(/invalidateQueries\(\{ queryKey: \['transactions'\] \}\)/);
  });
});
