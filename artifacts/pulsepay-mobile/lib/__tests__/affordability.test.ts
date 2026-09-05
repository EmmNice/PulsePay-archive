/**
 * The pre-PIN affordability check.
 *
 * The reported defect: a ₦20,750 DStv package against a ₦7,310 wallet rendered an ordinary
 * enabled "Confirm & Pay ₦20,750.00", opened the PIN keypad, and took four digits plus a
 * fingerprint before the server refused it. Every such attempt spends a PIN entry against the
 * customer's lockout counter, raises a fraud-control event and leaves a failed row in their
 * history — for a debit that was arithmetically impossible before they were asked to authorise
 * it.
 *
 * The subtle half is what must NOT happen: an unknown balance must never block, or a slow
 * network turns into "insufficient funds" shown to somebody who has the money.
 */
import { describe, it, expect } from 'vitest';

import { checkAffordability } from '../affordability';

describe('a balance that is not known blocks nothing', () => {
  /*
   * `sourceBalance` is optional and comes from a query that can be in flight or failed.
   * Reading a missing balance as zero is the failure that would be worse than the bug being
   * fixed: it refuses payments from funded wallets.
   */
  it.each([undefined, null, NaN, Infinity, -Infinity])('treats %s as unknown', (balance) => {
    const result = checkAffordability(20750, balance as number | null | undefined);
    expect(result.known).toBe(false);
    expect(result.affordable).toBe(true);
    expect(result.shortfall).toBe(0);
  });

  it('treats an unstateable total as unknown too', () => {
    /*
     * Reachable while the convenience fee is still loading. Blocking then would flash
     * "insufficient funds" during an ordinary render.
     */
    for (const payable of [undefined, null, NaN, Infinity]) {
      const result = checkAffordability(payable as number | null | undefined, 7310);
      expect(result.known).toBe(false);
      expect(result.affordable).toBe(true);
    }
  });
});

describe('the reported case', () => {
  it('refuses ₦20,750 against a ₦7,310 balance and names the shortfall', () => {
    const result = checkAffordability(20750, 7310);
    expect(result.known).toBe(true);
    expect(result.affordable).toBe(false);
    // The number the customer is about to type into the top-up screen.
    expect(result.shortfall).toBe(13440);
  });

  it('allows the ₦6,000 package the same wallet could afford', () => {
    // The other screenshot: same ₦7,310 balance, DStv Yanga at ₦6,000. Must still go through.
    const result = checkAffordability(6000, 7310);
    expect(result.affordable).toBe(true);
    expect(result.shortfall).toBe(0);
  });
});

describe('the boundary', () => {
  it('allows spending the balance down to exactly zero', () => {
    /*
     * `>=`, not `>`. Refusing a payment for the customer's entire balance would be a new bug
     * of the same family — telling somebody with exactly enough that they do not have enough.
     */
    expect(checkAffordability(7310, 7310).affordable).toBe(true);
  });

  it('refuses one kobo more than the balance', () => {
    const result = checkAffordability(7310.01, 7310);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBeCloseTo(0.01, 10);
  });

  it('does not decide a kobo-exact case on floating-point luck', () => {
    /*
     * Why the comparison is done in integer kobo. These values have been through a JSON
     * `numeric` and a `parseFloat` by the time they arrive, and `0.1 + 0.2 > 0.3` is true in
     * binary floating point — so a naive `payable > balance` can report a shortfall of ₦0.00,
     * which is the worst thing this screen could say.
     */
    expect(checkAffordability(0.1 + 0.2, 0.3).affordable).toBe(true);
    expect(checkAffordability(1000.1 + 2000.2, 3000.3).affordable).toBe(true);
  });

  it('never reports a shortfall of zero when it refuses', () => {
    // A refusal that cannot state a positive difference is a refusal nobody can act on.
    for (const [payable, balance] of [
      [7310.01, 7310],
      [20750, 7310],
      [0.02, 0.01],
      [1_000_000, 0],
    ]) {
      const result = checkAffordability(payable, balance);
      expect(result.affordable).toBe(false);
      expect(result.shortfall).toBeGreaterThan(0);
    }
  });
});

describe('degenerate totals', () => {
  it('does not refuse a zero or negative total', () => {
    /*
     * Not reachable from the current screens, but "you are short" for a payment of nothing is
     * nonsense, and a guard that produces nonsense in an unreachable state eventually meets a
     * state that reaches it.
     */
    expect(checkAffordability(0, 0).affordable).toBe(true);
    expect(checkAffordability(-5, 0).affordable).toBe(true);
  });

  it('refuses any positive total against an empty wallet', () => {
    const result = checkAffordability(100, 0);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBe(100);
  });
});
