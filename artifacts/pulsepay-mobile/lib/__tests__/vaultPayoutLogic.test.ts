/**
 * The vault screens after withdrawals stopped being instant.
 *
 * ## What is at stake
 *
 * A withdrawal now takes the money out of the vault and holds it for thirty minutes. For that
 * window `saved_amount` is 0 and `is_broken` is true — which is byte-for-byte identical to a
 * vault that was paid out weeks ago. The customer's savings appear to be gone and their wallet
 * has not moved. That is the same "where is my money" complaint that produced the hold, arrived
 * at from the opposite direction, and the only thing that distinguishes the two states is the
 * payout list. So these are not formatting tests.
 *
 * The other half is the Cancel button. It is the entire anti-fraud value of the hold, and every
 * property that decides whether it appears is asserted here — including that the client never
 * decides it for itself.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EARLY_BREAK_RATE_COPY,
  LOCK_OPTIONS,
  payoutEtaLabel,
  pendingPayoutFor,
  pendingPayouts,
  toVaultPayout,
  toVaultPayouts,
  vaultStatus,
  withPendingPayouts,
  type VaultPayout,
} from '../vaultLogic';

const rawPending = {
  id: 7,
  vaultId: 3,
  vaultName: 'Rent Fund',
  gross: 10000,
  penalty: 250,
  net: 9750,
  status: 'pending',
  requestedAt: '2026-09-04T12:00:00.000Z',
  availableAt: '2026-09-04T12:30:00.000Z',
  holdMinutes: 30,
  minutesRemaining: 24,
  cancellable: true,
};

describe('reading a payout off the wire', () => {
  it('carries the gross, the penalty and the net separately', () => {
    /*
     * All three are needed and none is derivable from another on the client. `net` is what
     * arrives, `gross` is what cancelling restores, and `penalty` is the difference the customer
     * will otherwise ask support about.
     */
    const p = toVaultPayout(rawPending);
    expect(p).toMatchObject({ gross: 10000, penalty: 250, net: 9750 });
  });

  it('trusts the SERVER for cancellable, never the device clock', () => {
    /*
     * The most important line in this module. Deriving cancellability from `availableAt` against
     * the phone's own clock shows a Cancel button the server will refuse (clock behind) or hides
     * one that would have worked (clock ahead). The second costs the customer their principal in
     * exactly the scenario the hold exists for, so the flag is the server's answer and the client
     * only ever narrows it.
     */
    expect(toVaultPayout({ ...rawPending, cancellable: false }).cancellable).toBe(false);
    expect(toVaultPayout({ ...rawPending, cancellable: undefined }).cancellable).toBe(false);
  });

  it('will not offer to cancel a payout that is no longer pending, whatever the flag says', () => {
    // Belt and braces: a `credited` payout with a stale `cancellable: true` must not render a
    // button that would try to pull money back out of a wallet.
    const credited = toVaultPayout({ ...rawPending, status: 'credited', cancellable: true });
    expect(credited.cancellable).toBe(false);
  });

  it('treats an unrecognised status as failed rather than pending', () => {
    /*
     * Pending is the only status that renders a countdown and a Cancel button, so guessing it
     * would offer to cancel something we do not understand. `failed` at least reads as "talk to
     * us", which is the right outcome for a state this build has never heard of.
     */
    expect(toVaultPayout({ ...rawPending, status: 'quantum' }).status).toBe('failed');
    expect(toVaultPayout({ ...rawPending, status: null }).status).toBe('failed');
  });

  it('survives a non-array payload instead of throwing on the vault screen', () => {
    // An error body or an HTML page reaching this would otherwise blank the screen.
    expect(toVaultPayouts(null)).toEqual([]);
    expect(toVaultPayouts({ message: 'nope' })).toEqual([]);
  });

  it('never renders NaN for a missing money field', () => {
    // `formatNaira(NaN)` puts "₦NaN" in front of a customer.
    const p = toVaultPayout({ id: 1, vaultId: 1 });
    expect(p.gross).toBe(0);
    expect(p.net).toBe(0);
    expect(p.minutesRemaining).toBe(0);
  });

  it('falls back to a 30-minute hold rather than 0 if the server omits it', () => {
    // A zero hold would render "Arriving now" over money that has not moved.
    expect(toVaultPayout({ id: 1, vaultId: 1, status: 'pending' }).holdMinutes).toBe(30);
  });
});

describe('a vault with a withdrawal in flight', () => {
  const payouts: VaultPayout[] = [toVaultPayout(rawPending)];
  const vaults = [
    { id: 3, name: 'Rent Fund', balance: 0, target: 50000, status: 'broken' },
    { id: 4, name: 'Car Fund', balance: 2000, target: 9000, status: 'active' },
  ];

  it('reads as withdrawing, not as closed', () => {
    /*
     * THE distinction. `vaultStatus()` only sees the row's booleans, and a vault mid-withdrawal
     * has exactly the booleans of one paid out long ago. One is finished; the other is thirty
     * minutes from finishing and can still be stopped.
     */
    const [rent, car] = withPendingPayouts(vaults, payouts);
    expect(rent.status).toBe('withdrawing');
    expect(car.status).toBe('active');
  });

  it('leaves every vault alone when nothing is in flight', () => {
    expect(withPendingPayouts(vaults, [])).toEqual(vaults);
  });

  it('does not re-status a vault whose payout already settled', () => {
    // Otherwise a vault stays "Withdrawing" for ever after the money has landed.
    const settled = [toVaultPayout({ ...rawPending, status: 'credited' })];
    expect(withPendingPayouts(vaults, settled)[0].status).toBe('broken');
  });

  it('does not re-status a vault whose payout was cancelled', () => {
    const cancelled = [toVaultPayout({ ...rawPending, status: 'cancelled' })];
    expect(withPendingPayouts(vaults, cancelled)[0].status).toBe('broken');
  });

  it('finds the in-flight payout for one vault and only that vault', () => {
    expect(pendingPayoutFor(payouts, 3)?.id).toBe(7);
    expect(pendingPayoutFor(payouts, 4)).toBeUndefined();
  });

  it('filters the list down to what is actually in flight', () => {
    const mixed = toVaultPayouts([
      rawPending,
      { ...rawPending, id: 8, status: 'credited' },
      { ...rawPending, id: 9, status: 'cancelled' },
    ]);
    expect(pendingPayouts(mixed).map((p) => p.id)).toEqual([7]);
  });

  it('still derives broken/completed/locked from the row when there is no payout', () => {
    // The pre-existing derivation must survive the addition.
    expect(vaultStatus({ isBroken: true, isCompleted: true, isLocked: false })).toBe('broken');
    expect(vaultStatus({ isBroken: false, isCompleted: true, isLocked: false })).toBe('completed');
    expect(vaultStatus({ isBroken: false, isCompleted: false, isLocked: true })).toBe('locked');
    expect(vaultStatus({ isBroken: false, isCompleted: false, isLocked: false })).toBe('active');
  });
});

describe('the countdown copy', () => {
  it('names the minutes left', () => {
    expect(payoutEtaLabel({ minutesRemaining: 24 })).toBe('Arriving in about 24 minutes');
  });

  it('is singular at one minute', () => {
    expect(payoutEtaLabel({ minutesRemaining: 1 })).toBe('Arriving in about 1 minute');
  });

  it('says "Arriving now" — not "arrived" — once the hold has expired', () => {
    /*
     * Zero means the hold is up and the settlement pass has not run yet. The money has NOT
     * landed, so copy claiming it has would send the customer to look at a balance that has not
     * changed and conclude something is broken.
     */
    expect(payoutEtaLabel({ minutesRemaining: 0 })).toBe('Arriving now');
    expect(payoutEtaLabel({ minutesRemaining: -5 })).toBe('Arriving now');
  });
});

describe('creating a vault can actually lock it', () => {
  it('offers flexible plus six real lock periods', () => {
    /*
     * `lockDays` was never sent by the mobile create screen, so every vault a mobile customer
     * made was flexible — the early-break penalty could not apply to any of them, and the same
     * customer got a different product depending on which app they used.
     *
     * The short end (7, 14, 21) was added afterwards. A vault pays no interest and costs 2.5% to
     * break, so the useful commitment is often a fortnight; the list starting at 30 days meant
     * somebody saving for something three weeks out had to choose between paying the penalty and
     * having no commitment at all. The custom calendar covers everything in between — see
     * lib/__tests__/vaultLockDates.test.ts.
     */
    expect(LOCK_OPTIONS.map((o) => o.days)).toEqual([0, 7, 14, 21, 30, 90, 180]);
  });

  it('keeps flexible as an explicit choice of zero, not an absent field', () => {
    expect(LOCK_OPTIONS[0]).toMatchObject({ days: 0 });
  });

  it('states the penalty rate from one shared constant', () => {
    // Server: VAULT_EARLY_BREAK_PENALTY_LABEL. Web: EARLY_BREAK_RATE_COPY. They must agree.
    expect(EARLY_BREAK_RATE_COPY).toBe('2.5%');
  });
});

describe('the screens wire it up', () => {
  /*
   * Source assertions, because these are properties of a React tree that no unit test of a pure
   * function can reach, and each one, if lost, either hides money or offers an action that cannot
   * work. Comments and JSX comments are stripped so prose cannot satisfy a check.
   */
  const src = (p: string) =>
    readFileSync(join(__dirname, '..', '..', p), 'utf8')
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  const detail = src('app/vault-detail.tsx');
  /*
   * The vault LIST, which used to be embedded in the Services tab (`app/(tabs)/more.tsx`) and now
   * has its own screen. It was moved because the embedded version had to be capped at
   * `.slice(0, 2)` to keep Services a sensible height, and since withdrawn vaults are never
   * deleted those two slots filled with dead "Closed" rows and hid the live ones.
   */
  const list = src('app/vault.tsx');
  const services = src('app/(tabs)/more.tsx');
  const create = src('app/vault-create.tsx');
  const item = src('components/VaultItem.tsx');

  it('the detail screen fetches payouts and can cancel one', () => {
    expect(detail).toMatch(/\/api\/vault\/payouts/);
    expect(detail).toMatch(/\/api\/vault\/payouts\/\$\{pending\.id\}\/cancel/);
  });

  it('the detail screen only shows Cancel when the server said it is cancellable', () => {
    expect(detail).toMatch(/pending\.cancellable \?/);
  });

  it('the withdraw flow is quoted by the server, with NO amount field', () => {
    /*
     * The screen used to ask how much to withdraw and send `{ amount }`, which the server has
     * never read — it always breaks the vault and pays out everything. So withdrawing ₦500 from a
     * ₦10,000 locked vault emptied it and charged a penalty on the full ₦10,000. The screen was
     * selling a product that does not exist.
     */
    expect(detail).toMatch(/withdraw-preview/);
    expect(detail, 'a withdraw amount input promises partial withdrawals we do not implement')
      .not.toMatch(/withdrawAmount|setWithdrawAmount/);
  });

  it('the withdraw confirmation cannot be tapped before the quote arrives', () => {
    // Confirming against a placeholder is agreeing to a charge they were never shown.
    expect(detail).toMatch(/disabled=\{!quote/);
  });

  it('the detail screen invalidates every query a vault movement changes', () => {
    /*
     * It used to call `vaultQ.refetch()` alone, so the wallet, the transaction list and the vault
     * list on Services all stayed stale after a deposit — the money moved and three screens
     * disagreed about it.
     */
    for (const key of ['vault-payouts', 'vaults', 'wallet', 'transactions']) {
      expect(detail, `${key} is not invalidated`).toMatch(new RegExp(`queryKey: \\['${key}'\\]`));
    }
  });

  it('the vault list shows the countdown without needing a tap', () => {
    expect(list).toMatch(/withPendingPayouts/);
    expect(list).toMatch(/payoutEtaLabel/);
  });

  it('the vault list is NOT truncated, now that it has its own screen', () => {
    /*
     * The reason the move mattered. `.slice(0, 2)` was a workaround for living on a menu, and it
     * is how a customer's active vault became invisible behind two withdrawn ones.
     */
    expect(list, 'a hub must show every vault').not.toMatch(/\.slice\(0, ?2\)/);
  });

  it('the Services tab no longer embeds the vault list', () => {
    /*
     * Asserted as an absence so the section cannot creep back. It also means opening Services
     * costs two fewer requests: it fetches neither /api/vault nor /api/vault/payouts.
     */
    expect(services).not.toMatch(/VaultItem/);
    expect(services).not.toMatch(/\/api\/vault/);
  });

  it('VaultItem actually reads vault.status', () => {
    /*
     * It never did. A withdrawn vault and an unfunded one rendered identically — "₦0.00 of
     * ₦50,000.00 — 0%" — so the status the app went to the trouble of deriving was invisible.
     */
    expect(item).toMatch(/vault\.status/);
    expect(item).toMatch(/withdrawing/);
  });

  it('the create screen sends lockDays', () => {
    expect(create).toMatch(/lockDays/);
    expect(create).toMatch(/targetAmount: t, lockDays/);
  });
});
